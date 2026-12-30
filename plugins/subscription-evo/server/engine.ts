import { randomUUID, createHash } from 'node:crypto';
import type { PluginHookPayload } from '@getpaseo/plugin/server';
import type { z } from 'zod';
import * as rpc from '../shared/contracts';
import {
  freshPolicy,
  MAX_RECOVERY_ATTEMPTS,
  queued,
  timedMessage,
  type Job,
  type State,
  type Trigger,
} from '../shared/model';
import { classifyError, retryDelay, retryAfter } from '../shared/policy';
import {
  fingerprint,
  idle,
  providerKey,
  PreconditionChanged,
  SendNotStarted,
  SendRejected,
  type Agent,
  type Bridge,
} from './bridge';
import { Store } from './store';
import { SubmissionRejected } from './rejection';
import { LaunchQueue, type LaunchBridge } from './launches';
import { UsageMonitor, USAGE_INTERVAL, USAGE_TTL, type Notifier } from './usage';

type Add = z.output<typeof rpc.add.input>;
type Edit = z.output<typeof rpc.edit.input>;
type Save = z.output<typeof rpc.policy.input>;
type End = PluginHookPayload<'agent.turn.after'>;
const DAY = 86_400_000;

function needsSchedulerCheck(job: Job, now: number) {
  if (job.status === 'sent' && job.wait === 'post-send-sync') return true;
  if (!queued(job)) return job.status === 'unknown';
  if (job.paused) return false;
  // A fixed deadline needs no host reads until it is due. Lifecycle hooks still run.
  return !timedMessage(job) || job.quotaHold || (job.dueAt ?? 0) <= now;
}

// A pre-existing queue may contain retries from when delivery and the two
// triggers could be configured independently. Never revive those on enable.
function obsoleteContinuation(state: State, job: Job) {
  if (job.source === 'user') return false;
  const p = state.policies[job.agentId];
  return (
    !p?.automatic ||
    p.paused ||
    (job.quotaHold && !p.quotaResume) ||
    !(job.source === 'retry' ? p.retry : p.quotaResume)
  );
}

function retryableDisconnect(job: Job) {
  return job.recoveryAttempts !== undefined && job.recoveryAttempts < MAX_RECOVERY_ATTEMPTS;
}

/** One serialized scheduler per installation. No host queue or provider configuration is mutated. */
export class Engine {
  private tail: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private epoch = 0;
  private globalFence = 0;
  private sessionFences = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private stable = new Map<string, { value: string; at: number }>();
  private nextCheckAt = new Map<string, number>();
  private connectionWaiting = new Set<string>();
  private notifiedUnknown = new Set<string>();
  private reconnectAttempts = 0;
  private nextReconnectAt = 0;
  private reconnectEpoch = 0;
  private readonly usageMonitor: UsageMonitor;
  readonly launches: LaunchQueue;
  reconnecting = false;
  error: string | null = null;
  errorCode: string | null = null;
  constructor(
    readonly store: Store,
    readonly bridge: Bridge & LaunchBridge,
    readonly now = Date.now,
    readonly random = Math.random,
    private readonly notifier?: Notifier,
  ) {
    this.usageMonitor = new UsageMonitor(bridge, now);
    this.launches = new LaunchQueue(store, bridge, now, notifier, () => this.markReconnecting());
  }
  private markReconnecting(at = this.now()) {
    if (this.store.fault) return;
    this.reconnectEpoch++;
    if (!this.reconnecting) {
      this.reconnecting = true;
      this.reconnectAttempts = 1;
      this.nextReconnectAt = at + 2000;
    }
  }
  private onReconnected() {
    this.reconnecting = false;
    this.reconnectAttempts = 0;
    this.nextReconnectAt = 0;
    this.error = null;
    this.errorCode = null;
    for (const id of this.connectionWaiting) this.nextCheckAt.delete(id);
    this.connectionWaiting.clear();
    for (const job of this.store.state.jobs) {
      if (job.status === 'unknown' && retryableDisconnect(job)) {
        this.nextCheckAt.delete(job.id);
      }
    }
    this.launches.onReconnected();
  }
  wakeAgent(agentId: string) {
    this.stable.delete(agentId);
    for (const job of this.store.state.jobs) {
      if (job.agentId === agentId && queued(job) && !this.connectionWaiting.has(job.id)) {
        this.nextCheckAt.delete(job.id);
      }
    }
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.tail.then(() => {
      if (this.stopped) throw new Error('Scheduler stopped');
      return operation();
    });
    this.tail = task.catch(() => {});
    return task;
  }
  start() {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      void this.launches.tick()?.catch(() => {
        if (this.store.fault) {
          this.error = this.store.fault;
          this.errorCode = 'storage-fault';
        } else {
          this.markReconnecting();
        }
      });
      if (this.ticking) return;
      this.ticking = true;
      void this.tickMessages()
        .catch(() => {
          if (this.store.fault) {
            this.error = this.store.fault;
            this.errorCode = 'storage-fault';
          } else {
            this.markReconnecting();
          }
        })
        .finally(() => {
          this.ticking = false;
        });
    }, 2500);
    this.timer.unref?.();
  }
  fence(agentId?: string) {
    if (agentId === undefined) this.globalFence = ++this.epoch;
    else if (this.store.state.policies[agentId]) this.sessionFences.set(agentId, ++this.epoch);
  }
  async stop() {
    this.stopped = true;
    this.fence();
    if (this.timer) clearInterval(this.timer);
    const launching = this.launches.stop();
    await this.bridge.close();
    await Promise.allSettled([this.tail, launching]);
    await this.store.close();
  }
  snapshot(agentId: string): State {
    const state = structuredClone(this.store.state);
    state.jobs = state.jobs.filter((j) => j.agentId === agentId);
    // Cache deadlines are local to this process. Never persist them or bump
    // the edit revision on every failed poll.
    const last = this.usageMonitor.get(agentId);
    if (last) {
      const job = state.jobs.find((j) => j.id === last.jobId);
      if (
        job &&
        queued(job) &&
        !job.paused &&
        job.wait.startsWith('quota-') &&
        job.wait !== 'quota-poll-wait' &&
        last.at + USAGE_TTL < job.expiresAt
      ) {
        job.quotaRetryAt = last.at + USAGE_TTL;
      }
    }
    state.launches = [];
    delete state.retiredLaunchRequests;
    state.policies = state.policies[agentId] ? { [agentId]: state.policies[agentId] } : {};
    state.events = [];
    return state;
  }
  private policy(state: State, agent: Agent) {
    const existing = state.policies[agent.id];
    const key = providerKey(agent);
    if (!existing) {
      if (Object.keys(state.policies).length >= 100)
        throw new SubmissionRejected('Session limit reached');
      state.policies[agent.id] = {
        ...freshPolicy(),
        observedUserAt: agent.lastUserMessageAt,
        providerKey: key,
      };
    } else if (existing.providerKey !== key) {
      this.pause(state, agent.id, 'session-changed');
      existing.providerKey = key;
      existing.observedUserAt = agent.lastUserMessageAt;
      existing.retryCount = 0;
      this.usageMonitor.clearAgent(agent.id);
      for (const j of state.jobs) {
        if (j.agentId === agent.id && queued(j) && (j.trigger.kind === 'quota' || j.quotaHold)) {
          j.quotaIds = [];
          j.quotaWindowIds = [];
          j.quotaObservedAt = this.now();
          j.dueAt = null;
          j.revision++;
        }
      }
    }
    return state.policies[agent.id];
  }
  private newJob(state: State, input: Add, source: Job['source']) {
    if (state.jobs.length >= 500)
      throw new SubmissionRejected(
        'Queue history is full. Export and reset the plugin store before adding more.',
      );
    const now = this.now();
    const { allowDelivery, ...message } = input;
    const job: Job = {
      ...message,
      id: randomUUID(),
      source,
      createdAt: now,
      expiresAt: Math.max(now + 7 * DAY, input.trigger.kind === 'at' ? input.trigger.at + DAY : 0),
      dueAt:
        input.trigger.kind === 'at' ? input.trigger.at : input.trigger.kind === 'idle' ? now : null,
      status: 'queued',
      paused: allowDelivery === false,
      manual: source === 'user' && allowDelivery === true,
      deliveryRequested: allowDelivery === true,
      lastEdit: null,
      revision: 0,
      wait: allowDelivery === false ? 'paused' : 'queued',
      messageId: randomUUID(),
      frozenText: null,
      quotaIds: [],
      quotaWindowIds: [],
      sawExhausted: source === 'quota',
      sampledDelayMs: null,
      quotaHold: false,
      quotaObservedAt: source === 'quota' ? now : null,
    };
    state.jobs.push(job);
    return job;
  }
  private validateTrigger(trigger: Trigger) {
    if (trigger.kind === 'at' && (trigger.at <= this.now() || trigger.at > this.now() + 365 * DAY))
      throw new SubmissionRejected('Choose a future time within one year');
  }
  async submit(input: Add) {
    try {
      return await this.add(input);
    } catch (error) {
      if (error instanceof SubmissionRejected) return { rejected: error.message };
      // A storage or transport error can mean the write already happened.
      throw error;
    }
  }
  add(input: Add) {
    this.fence(input.agentId);
    return this.serial(async () => {
      const existing = this.store.state.jobs.find(
        (j) => j.requestId === input.requestId && j.agentId === input.agentId,
      );
      if (existing) {
        if (
          existing.text !== input.text ||
          existing.deliveryRequested !== (input.allowDelivery === true) ||
          JSON.stringify(existing.trigger) !== JSON.stringify(input.trigger)
        )
          throw new Error('Request ID already used for different content');
        return { id: existing.id };
      }
      this.validateTrigger(input.trigger);
      let agent: Agent;
      try {
        agent = await this.bridge.snapshot(input.agentId);
      } catch {
        throw new SubmissionRejected('Session unavailable. Refresh and try again.');
      }
      if (agent.archivedAt || agent.internal)
        throw new SubmissionRejected('This session cannot accept queued messages');
      return this.store.change((s) => {
        this.validateTrigger(input.trigger);
        this.policy(s, agent);
        return { id: this.newJob(s, input, 'user').id };
      });
    });
  }
  edit(input: Edit) {
    this.fence(input.agentId);
    return this.serial(async () => {
      const result = await this.store.change((s) => {
        const j = s.jobs.find((j) => j.id === input.id && j.agentId === input.agentId);
        const signature = createHash('sha256')
          .update(
            JSON.stringify({
              revision: input.revision,
              text: input.text,
              trigger: input.trigger,
              allowDelivery: input.allowDelivery,
            }),
          )
          .digest('hex');
        if (j && input.action === 'edit' && input.requestId && j.lastEdit?.id === input.requestId) {
          if (j.lastEdit.signature !== signature)
            throw new SubmissionRejected('Edit ID already used for different content');
          return { ok: true, job: structuredClone(j) };
        }
        if (!j || j.revision !== input.revision)
          throw new SubmissionRejected('Queue changed. Refresh before editing.');
        if (
          (j.status === 'unknown' && input.action === 'cancel') ||
          (queued(j) && j.recoveryAttempts)
        ) {
          if (input.action !== 'cancel')
            throw new SubmissionRejected(
              'Delivery is unconfirmed. Review the original message before dismissing it.',
            );
          j.status = 'canceled';
          j.revision++;
          return { ok: true, job: structuredClone(j) };
        }
        if (!queued(j))
          throw new SubmissionRejected('Message is already being delivered or has finished');
        if (input.action === 'cancel' || input.action === 'withdraw') {
          j.status = 'canceled';
          j.wait = 'withdrawn';
        }
        if (input.action === 'up') {
          const index = s.jobs.indexOf(j);
          const previous = s.jobs
            .slice(0, index)
            .findLastIndex((x) => x.agentId === j.agentId && queued(x));
          if (previous >= 0) {
            s.jobs[previous].revision++;
            [s.jobs[previous], s.jobs[index]] = [s.jobs[index], s.jobs[previous]];
          }
        }
        if (input.action === 'edit') {
          if (j.source !== 'user')
            throw new SubmissionRejected('Only your queued messages can be edited');
          if (input.text) j.text = input.text;
          j.frozenText = null;
          if (input.trigger && JSON.stringify(input.trigger) !== JSON.stringify(j.trigger)) {
            this.validateTrigger(input.trigger);
            const keepQuota =
              (j.trigger.kind === 'quota' || j.quotaHold) && input.trigger.kind === 'quota';
            // An explicit new trigger replaces a hold added by automatic recovery.
            j.quotaHold = false;
            j.trigger = input.trigger;
            j.expiresAt = Math.max(
              this.now() + 7 * DAY,
              input.trigger.kind === 'at' ? input.trigger.at + DAY : 0,
            );
            j.dueAt =
              input.trigger.kind === 'at'
                ? input.trigger.at
                : input.trigger.kind === 'idle'
                  ? this.now()
                  : null;
            if (!keepQuota) {
              j.quotaIds = [];
              j.quotaWindowIds = [];
              j.quotaObservedAt = null;
              j.sawExhausted = false;
            }
            j.sampledDelayMs = null;
          }
          if (j.trigger.kind === 'quota' || j.quotaHold) this.usageMonitor.clearAgent(j.agentId);
          j.manual = input.allowDelivery === true;
          j.paused = !j.manual;
          j.wait = j.paused ? 'paused' : 'queued';
          if (input.requestId) j.lastEdit = { id: input.requestId, signature };
        }
        j.revision++;
        return { ok: true, job: structuredClone(j) };
      });
      this.nextCheckAt.delete(input.id);
      this.connectionWaiting.delete(input.id);
      this.notifiedUnknown.delete(input.id);
      return result;
    });
  }
  async revise(input: z.output<typeof rpc.revise.input>) {
    try {
      return await this.edit(input);
    } catch (error) {
      if (error instanceof SubmissionRejected) return { rejected: error.message };
      throw error;
    }
  }
  save(input: Save) {
    this.fence(input.agentId);
    return this.serial(async () => {
      const agent = await this.bridge.snapshot(input.agentId);
      const prior = this.store.state.policies[agent.id];
      if (input.values.automatic) {
        if (agent.archivedAt || agent.internal)
          throw new Error('This session cannot accept automatic continuation');
        // A settings edit cannot acknowledge a takeover or a new provider on behalf
        // of the user. Persist that transition even though the stale save fails.
        if (prior?.automatic && (!prior.paused || prior.providerKey !== providerKey(agent))) {
          if (!(await this.observe(agent)))
            throw new Error('Session changed. Refresh before saving.');
        }
        if (!input.values.paused && agent.pendingPermissions.length)
          throw new Error('Resolve pending permissions before enabling automatic continuation');
      }
      if (agent.provider === 'codex' && input.values.automatic && !input.values.nativeGoalOff)
        throw new Error('Confirm native /goal is off before enabling automatic delivery');
      await this.store.change((s) => {
        if (s.revision !== input.revision)
          throw new Error('Settings changed. Refresh before saving.');
        const p = this.policy(s, agent);
        const wasActive = p.automatic && !p.paused;
        if (
          !p.automatic ||
          !input.values.automatic ||
          (p.paused && !input.values.paused) ||
          p.observedUserAt !== agent.lastUserMessageAt
        )
          p.retryCount = 0;
        Object.assign(p, input.values, {
          observedUserAt: agent.lastUserMessageAt,
          notice: input.values.paused ? p.notice : '',
        });
        if (!p.automatic || !p.quotaResume) {
          for (const j of s.jobs) {
            if (
              j.agentId !== agent.id ||
              !queued(j) ||
              j.source !== 'user' ||
              !j.quotaHold ||
              j.trigger.kind === 'quota'
            )
              continue;
            j.quotaHold = false;
            j.sawExhausted = false;
            j.quotaObservedAt = null;
            j.quotaIds = [];
            j.quotaWindowIds = [];
            j.sampledDelayMs = null;
            j.dueAt = j.trigger.kind === 'at' ? j.trigger.at : j.createdAt;
            j.wait = j.paused ? 'paused' : 'queued';
            j.revision++;
          }
        }
        if (p.automatic && !p.paused && p.retryCount > p.maxRetries)
          this.pause(s, agent.id, 'retry-budget');
        else if (!wasActive || !p.automatic || p.paused) this.cancelAuto(s, agent.id);
        else {
          if (!p.retry) this.cancelAuto(s, agent.id, 'retry');
          if (!p.quotaResume) this.cancelAuto(s, agent.id, 'quota');
        }
      });
      this.stable.delete(input.agentId);
      return { ok: true };
    });
  }
  private cancelAuto(s: State, agentId: string, source?: Job['source']) {
    for (const j of s.jobs) {
      if (j.agentId !== agentId || j.source === 'user') continue;
      if (source && source !== j.source && !(source === 'quota' && j.quotaHold)) continue;
      if (queued(j)) {
        j.status = 'canceled';
        j.wait = 'canceled';
        j.revision++;
      } else if (j.status === 'unknown' && retryableDisconnect(j)) {
        // It may already be accepted. Keep checking the receipt but revoke retries.
        delete j.recoveryAttempts;
        j.revision++;
      }
    }
  }
  private pause(s: State, agentId: string, reason: string) {
    const p = s.policies[agentId];
    if (!p) return;
    p.paused = true;
    p.notice = reason;
    this.cancelAuto(s, agentId);
    this.stable.delete(agentId);
  }
  pauseAgent(agentId: string, reason: string) {
    this.fence(agentId);
    return this.serial(async () => {
      if (this.store.state.policies[agentId])
        await this.store.change((s) => this.pause(s, agentId, reason));
    });
  }
  private holdAfterQuotaFailure(s: State, id: string, pending: Job[]) {
    const policy = s.policies[id];
    const recover =
      policy.automatic &&
      !policy.paused &&
      policy.quotaResume &&
      policy.retryCount < policy.maxRetries;
    const held = recover
      ? pending
      : pending.filter((j) => j.source === 'user' && j.trigger.kind === 'quota');
    if (recover && held.length) policy.retryCount++;
    for (const j of held) {
      j.quotaHold = true;
      j.sawExhausted = true;
      j.quotaObservedAt = this.now();
      j.dueAt = null;
      j.sampledDelayMs = null;
      j.wait = 'quota-exhausted';
      j.revision++;
    }
    // Stop unapproved continuation without revoking a user's deadline or quota schedule.
    if (!held.length || held.length < pending.length) this.pause(s, id, 'error-quota');
  }
  private async observe(agent: Agent) {
    const p = this.store.state.policies[agent.id];
    if (!p) return false;
    if (agent.archivedAt || agent.internal) {
      await this.store.change((s) => this.pause(s, agent.id, 'session-changed'));
      return false;
    }
    const pendingSync = this.store.state.jobs.filter(
      (j) =>
        j.agentId === agent.id &&
        j.status === 'sent' &&
        (j.wait === 'queued-on-host' || j.wait === 'post-send-sync'),
    );
    if (
      p.providerKey !== providerKey(agent) &&
      (pendingSync.length ||
        (p.observedUserAt !== null && p.observedUserAt === agent.lastUserMessageAt)) &&
      agent.persistence !== null &&
      p.providerKey === JSON.stringify([agent.provider, agent.model, null])
    ) {
      await this.store.change((s) => {
        s.policies[agent.id].providerKey = providerKey(agent);
      });
    }
    if (this.store.state.policies[agent.id].providerKey !== providerKey(agent)) {
      await this.store.change((s) => this.policy(s, agent));
      return false;
    }
    if (agent.pendingPermissions.length && p.automatic && !p.paused) {
      await this.store.change((s) => this.pause(s, agent.id, 'permission-requested'));
      return false;
    }
    const changed = p.observedUserAt !== agent.lastUserMessageAt;
    if (!changed && !pendingSync.some((j) => j.wait === 'post-send-sync')) return true;
    // A single timeline read reconciles a whole batch. Only the latest message
    // can account for the changed timestamp, even when older sends are visible.
    const history = pendingSync.length ? await this.bridge.userMessageIds(agent.id) : null;
    const delivered = pendingSync.some((j) => history?.latest.includes(j.messageId));
    const confirmed = new Set(history?.recent);
    await this.store.change((s) => {
      for (const j of s.jobs) {
        if (j.agentId !== agent.id || j.status !== 'sent') continue;
        if (
          confirmed.has(j.messageId) &&
          (j.wait === 'queued-on-host' || j.wait === 'post-send-sync')
        )
          j.wait = 'sent';
        // The host can acknowledge before the timeline or snapshot catches up.
        // Keep the ID for the next user timestamp without polling indefinitely.
        else if (j.wait === 'post-send-sync') j.wait = changed ? 'sent' : 'queued-on-host';
        else continue;
        j.revision++;
      }
      if (changed && !delivered) this.pause(s, agent.id, 'manual-input');
      s.policies[agent.id].observedUserAt = agent.lastUserMessageAt;
    });
    return !changed || delivered;
  }
  ended(event: End) {
    this.fence(event.agent.id);
    return this.serial(async () => {
      const id = event.agent.id;
      if (!this.store.state.policies[id]) return;
      const key = event.turnId ? `${id}:${event.turnId}` : null;
      if (key && this.store.state.events.includes(key)) return;
      // Cancellation must revoke outstanding retries even if the daemon cannot
      // immediately provide a fresh snapshot or the canceled turn had no ID.
      if (event.outcome.kind === 'canceled') {
        await this.store.change((s) => {
          if (key) this.remember(s, key);
          this.pause(s, id, 'turn-canceled');
        });
        return;
      }
      if (!key) return;
      const agent = await this.bridge.snapshot(id);
      const observed = await this.observe(agent);
      const failure =
        event.outcome.kind === 'failed'
          ? classifyError(event.outcome.error.message, event.outcome.error.code)
          : null;
      if (failure === 'quota') this.usageMonitor.clearAgent(id);
      await this.store.change((s) => {
        // Even a skipped event must not become a new interruption after resume.
        this.remember(s, key);
        if (agent.activeTurn?.turnId && agent.activeTurn.turnId !== event.turnId) return;
        const policy = s.policies[id];
        if (!observed || policy.paused) {
          if (failure === 'quota') {
            const schedules = s.jobs.filter(
              (j) =>
                j.agentId === id &&
                queued(j) &&
                !j.paused &&
                j.source === 'user' &&
                j.trigger.kind === 'quota',
            );
            if (schedules.length) this.holdAfterQuotaFailure(s, id, schedules);
          }
          return;
        }
        policy.notice = '';
        if (event.outcome.kind === 'failed' && failure) {
          const { message } = event.outcome.error;
          const kind = failure;
          const pending = s.jobs.filter((j) => j.agentId === id && queued(j) && !j.paused);
          if (pending.length) {
            if (kind === 'quota') this.holdAfterQuotaFailure(s, id, pending);
            else if (kind !== 'transient') this.pause(s, id, `error-${kind}`);
            else if (!policy.paused) policy.notice = 'queue-already-pending';
            return;
          }
          if (!policy.automatic) return;
          if (
            (kind === 'quota' || kind === 'transient') &&
            s.jobs.some(
              (j) =>
                j.agentId === id &&
                (j.status === 'unknown' ||
                  (j.status === 'sent' && j.wait === 'queued-on-host' && j.expiresAt > this.now())),
            )
          ) {
            policy.notice = 'queue-already-pending';
            return;
          }
          if (kind === 'quota' && policy.quotaResume && policy.retryCount < policy.maxRetries) {
            policy.retryCount++;
            const j = this.newJob(
              s,
              {
                agentId: id,
                requestId: key,
                text: policy.continueText,
                trigger: {
                  kind: 'quota',
                  delay: policy.delay,
                },
              },
              'quota',
            );
            j.sawExhausted = true;
          } else if (
            kind === 'transient' &&
            policy.retry &&
            policy.retryCount < policy.maxRetries
          ) {
            policy.retryCount++;
            this.newJob(
              s,
              {
                agentId: id,
                requestId: key,
                text: policy.continueText,
                trigger: {
                  kind: 'at',
                  at:
                    this.now() + retryDelay(policy.retryCount, this.random(), retryAfter(message)),
                },
              },
              'retry',
            );
          } else {
            this.pause(
              s,
              id,
              ['transient', 'quota'].includes(kind) && policy.retryCount >= policy.maxRetries
                ? 'retry-budget'
                : `error-${kind}`,
            );
          }
        } else if (event.outcome.kind === 'completed') {
          this.cancelAuto(s, id);
          policy.retryCount = 0;
        }
      });
    });
  }
  private remember(s: State, key: string) {
    s.events = [...s.events.slice(-299), key];
  }
  private async wait(jobId: string, reason: string) {
    if (this.store.state.jobs.find((j) => j.id === jobId)?.wait === reason) return;
    await this.store.change((s) => {
      const j = s.jobs.find((j) => j.id === jobId);
      if (j && j.wait !== reason) {
        j.wait = reason;
        j.revision++;
      }
    });
  }
  private async holdQuota(jobId: string, reason: string) {
    const current = this.store.state.jobs.find((j) => j.id === jobId);
    if (!current || (current.wait === reason && current.dueAt === null)) return;
    let agentId = '';
    await this.store.change((s) => {
      const j = s.jobs.find((j) => j.id === jobId);
      if (!j || (j.wait === reason && j.dueAt === null)) return;
      agentId = j.agentId;
      j.dueAt = null;
      j.wait = reason;
      j.revision++;
    });
    if (agentId) this.stable.delete(agentId);
  }
  private async quota(job: Job, agent: Agent, force = false) {
    const outcome = await this.usageMonitor.check({
      jobId: job.id,
      agentId: job.agentId,
      providerKey: providerKey(agent),
      closedReportId:
        agent.status === 'closed' && job.quotaIds.length === 1 ? job.quotaIds[0] : undefined,
      minFetchedAt: Math.max(job.createdAt, job.quotaObservedAt ?? 0),
      requiredWindows: job.quotaWindowIds,
      force,
    });
    if (outcome.kind === 'rate-limited') {
      await this.wait(job.id, 'quota-poll-wait');
      return false;
    }
    if (outcome.kind === 'error') {
      await this.holdQuota(job.id, outcome.reason);
      return false;
    }
    const { result, fetchedAtMax } = outcome;
    if (result.kind === 'unknown') {
      await this.holdQuota(job.id, result.reason);
      return false;
    }
    let accountChanged = false;
    await this.store.change((s) => {
      const j = s.jobs.find((j) => j.id === job.id)!;
      if (j.quotaIds.length && JSON.stringify(j.quotaIds) !== JSON.stringify(result.ids)) {
        accountChanged = true;
        if (j.dueAt !== null || j.wait !== 'quota-account-changed') {
          j.dueAt = null;
          j.wait = 'quota-account-changed';
          j.revision++;
        }
        return;
      }
      j.quotaIds = result.ids;
      j.quotaWindowIds = result.windowIds;
      if (result.kind === 'exhausted') {
        j.sawExhausted = true;
        j.quotaObservedAt = Math.max(j.quotaObservedAt ?? 0, fetchedAtMax);
        j.dueAt = null;
        j.wait = 'quota-exhausted';
        return;
      }
      if (!j.sawExhausted && !(j.source === 'user' && j.trigger.kind === 'quota')) {
        j.wait = 'quota-awaiting-exhaustion';
        return;
      }
      if (j.dueAt === null && (j.trigger.kind === 'quota' || j.quotaHold)) {
        const delay = j.trigger.kind === 'quota' ? j.trigger.delay : s.policies[j.agentId].delay;
        j.sampledDelayMs ??= Math.round(
          (delay.min + (delay.max - delay.min) * this.random()) * 60_000,
        );
        j.dueAt = Math.max(
          this.now() + j.sampledDelayMs,
          j.trigger.kind === 'at' ? j.trigger.at : 0,
        );
      }
      if (j.wait !== 'quota-poll-wait' || (j.dueAt ?? 0) > this.now()) j.wait = 'time';
    });
    if (accountChanged) {
      this.stable.delete(job.agentId);
      return false;
    }
    return result.kind === 'available';
  }
  async tick() {
    await Promise.all([this.launches.tick(), this.tickMessages()]);
  }
  private tickMessages() {
    // Include invalidations queued after this pass, even before its first session runs.
    const epoch = this.epoch;
    return this.serial(async () => {
      if (this.store.fault) {
        this.error = this.store.fault;
        this.errorCode = 'storage-fault';
        throw new Error(this.store.fault);
      }
      const now = this.now();
      if (
        this.store.state.jobs.some(
          (j) => queued(j) && (j.expiresAt <= now || obsoleteContinuation(this.store.state, j)),
        )
      ) {
        await this.store.change((s) => {
          for (const j of s.jobs) {
            if (!queued(j)) continue;
            if (j.expiresAt <= now) j.status = 'expired';
            else if (obsoleteContinuation(s, j)) j.status = 'canceled';
            else continue;
            j.wait = j.status;
            j.revision++;
            this.nextCheckAt.delete(j.id);
            this.connectionWaiting.delete(j.id);
          }
        });
      }
      if (this.reconnecting) {
        if (now < this.nextReconnectAt) return;
        if (this.bridge.probe) {
          try {
            await this.bridge.probe();
            this.onReconnected();
            void this.launches.tick()?.catch(() => {
              if (!this.store.fault) this.markReconnecting();
            });
          } catch {
            this.reconnectAttempts++;
            this.nextReconnectAt =
              this.now() + Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempts - 1, 4));
            return;
          }
        }
      }
      // Give the next global usage request to a session that has waited longest.
      const ids = [
        ...new Set(
          this.store.state.jobs
            .filter((j) => needsSchedulerCheck(j, now) && (this.nextCheckAt.get(j.id) ?? 0) <= now)
            .map((j) => j.agentId),
        ),
      ].sort((a, b) => (this.usageMonitor.get(a)?.at ?? -1) - (this.usageMonitor.get(b)?.at ?? -1));
      if (this.reconnecting && !ids.length && !this.bridge.probe) {
        this.onReconnected();
        return;
      }
      let anyFailed = false;
      const wasReconnecting = this.reconnecting;
      const reconnectEpoch = this.reconnectEpoch;
      for (const id of ids) {
        if (this.stopped) return;
        const current = () =>
          this.globalFence <= epoch && (this.sessionFences.get(id) ?? 0) <= epoch;
        if (!current()) continue;
        try {
          await this.step(id, current);
        } catch {
          anyFailed = true;
          this.stable.delete(id);
          if (this.store.fault) {
            this.error = this.store.fault;
            this.errorCode = 'storage-fault';
            break;
          }
          if (this.bridge.probe) {
            try {
              await this.bridge.probe();
            } catch {
              this.reconnectAttempts++;
              this.reconnecting = true;
              this.nextReconnectAt =
                this.now() + Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempts - 1, 4));
              break;
            }
          }
        }
      }
      if (anyFailed && !this.store.fault) {
        if (!this.reconnecting) {
          this.reconnectAttempts++;
          this.reconnecting = true;
          this.nextReconnectAt =
            this.now() + Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempts - 1, 4));
        }
      } else if (!anyFailed && ids.length && !this.store.fault) {
        if (wasReconnecting && this.reconnectEpoch === reconnectEpoch) this.onReconnected();
        else if (this.error) {
          this.error = null;
          this.errorCode = null;
        }
      }
    });
  }
  private async step(id: string, current: () => boolean) {
    // An ambiguous send blocks this session, even if later queued messages are ready.
    const unknown = this.store.state.jobs.find((j) => j.agentId === id && j.status === 'unknown');
    if (unknown) {
      if ((this.nextCheckAt.get(unknown.id) ?? 0) > this.now()) return;
      const agent = await this.bridge.snapshot(id);
      if (!current()) return;
      const arrived = await this.bridge.hasMessage(id, unknown.messageId);
      if (arrived) {
        const { latest } = await this.bridge.userMessageIds(id);
        await this.store.change((s) => {
          const j = s.jobs.find((j) => j.id === unknown.id)!;
          j.status = 'sent';
          j.wait = 'sent';
          j.revision++;
          const policy = s.policies[id];
          if (policy) {
            if (
              agent.persistence !== null &&
              policy.providerKey === JSON.stringify([agent.provider, agent.model, null])
            ) {
              policy.providerKey = providerKey(agent);
            }
            if (latest.includes(unknown.messageId)) {
              policy.observedUserAt = agent.lastUserMessageAt;
            }
          }
        });
        this.nextCheckAt.delete(unknown.id);
        this.notifiedUnknown.delete(unknown.id);
        return;
      }
      if (unknown.expiresAt <= this.now()) {
        await this.store.change((s) => {
          const j = s.jobs.find((j) => j.id === unknown.id)!;
          j.status = 'expired';
          j.wait = 'expired';
          j.revision++;
        });
        this.nextCheckAt.delete(unknown.id);
        this.notifiedUnknown.delete(unknown.id);
        return;
      }
      if (agent.archivedAt || agent.internal) {
        await this.store.change((s) => this.pause(s, id, 'archived'));
        this.nextCheckAt.set(unknown.id, this.now() + 60_000);
        return;
      }
      if (retryableDisconnect(unknown) && !obsoleteContinuation(this.store.state, unknown)) {
        if (!idle(agent)) {
          this.nextCheckAt.set(unknown.id, this.now() + 5_000);
          return;
        }
        if (unknown.source !== 'user' && !(await this.observe(agent))) return;
        if (!current()) return;
        await this.store.change((s) => {
          const j = s.jobs.find((j) => j.id === unknown.id)!;
          j.status = 'queued';
          j.recoveryAttempts = (j.recoveryAttempts ?? 0) + 1;
          j.wait = 'connection-retry';
          j.revision++;
        });
        this.nextCheckAt.delete(unknown.id);
        return;
      }
      this.nextCheckAt.set(unknown.id, this.now() + 60_000);
      if (!this.notifiedUnknown.has(unknown.id)) {
        this.notifiedUnknown.add(unknown.id);
        this.notifier?.notify({
          title: 'Delivery outcome unknown',
          body: 'Could not confirm whether a queued message reached the conversation.',
          key: `evo-unknown:${unknown.id}`,
          open: { type: 'agent', agentId: id },
          data: { agentId: id, jobId: unknown.id, reason: 'outcome-unknown' },
        });
      }
      return;
    }
    const agent = await this.bridge.snapshot(id);
    if (!current()) return;
    const observed = await this.observe(agent);
    const p = this.store.state.policies[id];
    if (!p || agent.archivedAt || agent.internal) return;
    const waiting = this.store.state.jobs.filter((j) => j.agentId === id && queued(j) && !j.paused);
    const authorizedByPolicy = p.automatic && !p.paused;
    const first = waiting.find((j) => j.manual || authorizedByPolicy) ?? waiting[0];
    // Explicit deadlines must not wait behind idle, quota or later-timed messages.
    // Preserve queue order among ready deadlines; other work retains FIFO semantics.
    let job =
      waiting.find(
        (j) =>
          (j.manual || authorizedByPolicy) &&
          timedMessage(j) &&
          !j.quotaHold &&
          (this.nextCheckAt.get(j.id) ?? 0) <= this.now() &&
          j.dueAt !== null &&
          j.dueAt <= this.now(),
      ) ?? (observed || first?.manual ? first : undefined);
    if (!job || (this.nextCheckAt.get(job.id) ?? 0) > this.now()) return;
    this.nextCheckAt.delete(job.id);
    const timed = timedMessage(job);
    const authorized = job.source === 'user' && job.manual;
    if (p.paused && !authorized) {
      await this.wait(job.id, p.notice || 'paused');
      return;
    }
    if (!p.automatic && !authorized) {
      await this.wait(job.id, 'approval');
      return;
    }
    const checksQuota = job.trigger.kind === 'quota' || job.quotaHold;
    const previousUsage = this.usageMonitor.get(id);
    if (checksQuota && !(await this.quota(job, agent))) return;
    job = this.store.state.jobs.find((j) => j.id === job!.id)!;
    if (
      (this.store.state.policies[id].paused && !authorized) ||
      job.dueAt === null ||
      job.dueAt > this.now()
    ) {
      await this.wait(job.id, 'time');
      return;
    }
    if (agent.providerUnavailable || agent.pendingPermissions.length || (!timed && !idle(agent))) {
      this.stable.delete(id);
      await this.wait(
        job.id,
        agent.pendingPermissions.length
          ? 'permission'
          : agent.providerUnavailable
            ? 'provider-unavailable'
            : 'busy',
      );
      return;
    }
    if (!timed) {
      const value = fingerprint(agent);
      const prior = this.stable.get(id);
      if (!prior || prior.value !== value) {
        this.stable.set(id, { value, at: this.now() });
        await this.wait(job.id, 'idle-check');
        return;
      }
      if (this.now() - prior.at < 2000) return;
    }
    // Re-check every quota window immediately before dispatch. A countdown or an older
    // positive report cannot establish that all limits are still available now.
    if (job.trigger.kind === 'quota' || job.quotaHold) {
      const latest = this.usageMonitor.get(id);
      // A live check in this same pass already supplies the final report.
      if (!latest || latest === previousUsage || this.now() - latest.at >= USAGE_INTERVAL) {
        if (!(await this.quota(job, agent, true))) return;
      }
      job = this.store.state.jobs.find((j) => j.id === job!.id)!;
      if (
        (this.store.state.policies[id].paused && !authorized) ||
        job.dueAt === null ||
        job.dueAt > this.now()
      )
        return;
    }
    const expiresAt = job.expiresAt;
    const allowed = () => !this.stopped && !this.store.fault && current() && this.now() < expiresAt;
    if (!allowed()) return;
    const jobId = job.id;
    await this.store.change((s) => {
      const j = s.jobs.find((j) => j.id === jobId)!;
      // The exact payload and stable message ID are durable before any send is attempted.
      j.frozenText = j.text;
      j.status = 'dispatching';
      j.wait = 'sending';
    });
    job = this.store.state.jobs.find((j) => j.id === jobId)!;
    try {
      const sendResult = await this.bridge.send(
        id,
        job.frozenText!,
        job.messageId,
        agent,
        allowed,
        timed ? 'at' : 'idle',
      );
      await this.store.change((s) => {
        const j = s.jobs.find((j) => j.id === jobId)!;
        j.status = 'sent';
        j.wait = sendResult?.queued ? 'queued-on-host' : 'post-send-sync';
        j.revision++;
      });
      this.connectionWaiting.delete(jobId);
      this.notifiedUnknown.delete(jobId);
      await this.observe(await this.bridge.snapshot(id));
    } catch (error) {
      let notifyUnknown = false;
      await this.store.change((s) => {
        const j = s.jobs.find((j) => j.id === jobId)!;
        if (j.status === 'sent') {
          this.markReconnecting();
          return;
        }
        if (error instanceof SendNotStarted || error instanceof PreconditionChanged) {
          j.status = 'queued';
          if (error instanceof SendNotStarted) {
            this.connectionWaiting.add(jobId);
            this.nextCheckAt.set(jobId, this.now() + 30_000);
            j.wait = 'connection-retry';
          } else j.wait = timed ? 'queued' : 'idle-check';
        } else if (error instanceof SendRejected) {
          j.status = 'unknown';
          j.wait = 'outcome-unknown';
          delete j.recoveryAttempts;
          this.nextCheckAt.set(jobId, this.now() + 60_000);
          notifyUnknown = !this.notifiedUnknown.has(jobId);
          if (notifyUnknown) this.notifiedUnknown.add(jobId);
        } else {
          j.status = 'unknown';
          j.wait = 'outcome-unknown';
          j.recoveryAttempts ??= 0;
          this.nextCheckAt.set(jobId, this.now() + 5_000);
          this.markReconnecting();
          if (!retryableDisconnect(j) && !this.notifiedUnknown.has(jobId)) {
            notifyUnknown = true;
            this.notifiedUnknown.add(jobId);
          }
        }
        if (j.status !== 'queued' || current()) j.revision++;
      });
      if (notifyUnknown) {
        this.notifier?.notify({
          title: 'Delivery outcome unknown',
          body: 'Could not confirm whether a queued message reached the conversation.',
          key: `evo-unknown:${jobId}`,
          open: { type: 'agent', agentId: id },
          data: { agentId: id, jobId, reason: 'outcome-unknown' },
        });
      }
    } finally {
      this.stable.delete(id);
    }
  }
}
