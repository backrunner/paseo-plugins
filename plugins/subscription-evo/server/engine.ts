import { randomUUID, createHash } from 'node:crypto';
import type { PluginHookPayload } from '@getpaseo/plugin/server';
import type { z } from 'zod';
import * as rpc from '../shared/contracts';
import {
  freshPolicy,
  queued,
  timedMessage,
  goalPrompt,
  parseReport,
  type Job,
  type State,
  type Policy,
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
import { UsageMonitor, USAGE_INTERVAL, type Notifier } from './usage';

type Add = z.output<typeof rpc.add.input>;
type Edit = z.output<typeof rpc.edit.input>;
type Save = z.output<typeof rpc.policy.input>;
type GoalChange = z.output<typeof rpc.goal.input>;
type End = PluginHookPayload<'agent.turn.after'>;
const DAY = 86_400_000;

function needsSchedulerCheck(job: Job, now: number) {
  if (job.status === 'sent' && job.wait === 'post-send-sync') return true;
  if (!queued(job)) return job.status === 'unknown';
  if (job.paused) return false;
  // A fixed deadline needs no host reads until it is due. Lifecycle hooks still run.
  return !timedMessage(job) || job.quotaHold || (job.dueAt ?? 0) <= now;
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
  private unknownAttempts = new Map<string, number>();
  private unknownRejected = new Set<string>();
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
      if (job.status === 'unknown' && !this.unknownRejected.has(job.id)) {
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
    state.launches = [];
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
  private newJob(state: State, input: Add, source: Job['source'], goalId: string | null = null) {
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
      goalId,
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
        if (j.status === 'unknown' && input.action === 'cancel') {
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
              (j.trigger.kind === 'quota' || j.quotaHold) &&
              (input.trigger.kind === 'quota' || j.quotaHold);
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
            }
            j.sawExhausted = j.quotaHold;
            j.sampledDelayMs = null;
            if (j.quotaHold) j.dueAt = null;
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
      this.unknownAttempts.delete(input.id);
      this.unknownRejected.delete(input.id);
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
      if (agent.provider === 'codex' && input.values.automatic && !input.values.nativeGoalOff)
        throw new Error('Confirm native /goal is off before enabling automatic delivery');
      await this.store.change((s) => {
        if (s.revision !== input.revision)
          throw new Error('Settings changed. Refresh before saving.');
        const p = this.policy(s, agent);
        if (p.observedUserAt !== agent.lastUserMessageAt) p.retryCount = 0;
        Object.assign(p, input.values, {
          observedUserAt: agent.lastUserMessageAt,
          notice: '',
        });
        if (!p.retry) this.cancelAuto(s, agent.id, 'retry');
        if (!p.quotaResume) this.cancelAuto(s, agent.id, 'quota');
      });
      this.stable.delete(input.agentId);
      return { ok: true };
    });
  }
  goal(input: GoalChange) {
    this.fence(input.agentId);
    return this.serial(async () => {
      const agent = await this.bridge.snapshot(input.agentId);
      await this.store.change((s) => {
        if (s.revision !== input.revision) throw new Error('Goal changed. Refresh before saving.');
        const p = this.policy(s, agent);
        this.cancelAuto(s, agent.id);
        if (input.action === 'clear') {
          p.goal = null;
          return;
        }
        if (input.action === 'create') {
          if (!input.objective) throw new Error('Enter an objective');
          if (agent.provider === 'codex' && !input.nativeGoalOff)
            throw new Error('Turn off native /goal before starting an Evo goal');
          p.retryCount = 0;
          p.goal = {
            id: randomUUID(),
            objective: input.objective,
            status: 'active',
            turns: 0,
            maxTurns: input.maxTurns,
            expiresAt: this.now() + input.hours * 3_600_000,
            nonce: randomUUID(),
            progress: '',
            evidence: [],
            noProgress: 0,
            nativeGoalOff: input.nativeGoalOff,
          };
        } else {
          if (!p.goal || ['completed', 'budget'].includes(p.goal.status))
            throw new Error('Create a new goal to continue');
          p.goal.status = input.action === 'pause' ? 'paused' : 'active';
        }
        p.observedUserAt = agent.lastUserMessageAt;
        p.notice = '';
        if (p.goal?.status === 'active') this.enqueueGoal(s, agent.id, p);
      });
      return { ok: true };
    });
  }
  private cancelAuto(s: State, agentId: string, source?: Job['source']) {
    for (const j of s.jobs)
      if (
        j.agentId === agentId &&
        queued(j) &&
        j.source !== 'user' &&
        (!source || source === j.source)
      ) {
        j.status = 'canceled';
        j.revision++;
      }
  }
  private pause(s: State, agentId: string, reason: string) {
    const p = s.policies[agentId];
    if (!p) return;
    p.paused = true;
    p.notice = reason;
    if (p.goal?.status === 'active') p.goal.status = 'paused';
    this.cancelAuto(s, agentId);
    this.stable.delete(agentId);
  }
  pauseAgent(agentId: string, reason: string) {
    this.fence(agentId);
    return this.serial(() => this.store.change((s) => this.pause(s, agentId, reason)));
  }
  private holdAfterQuotaFailure(s: State, id: string, pending: Job[]) {
    const policy = s.policies[id];
    const recover = !policy.paused && policy.quotaResume && policy.retryCount < policy.maxRetries;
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
  private enqueueGoal(s: State, agentId: string, p: Policy) {
    const g = p.goal;
    if (!g || g.status !== 'active') return;
    if (g.turns >= g.maxTurns || this.now() >= g.expiresAt) {
      g.status = 'budget';
      return 'budget';
    }
    if (s.jobs.some((j) => j.agentId === agentId && queued(j))) {
      g.status = 'paused';
      p.notice = 'goal-queue-conflict';
      return;
    }
    g.nonce = randomUUID();
    this.newJob(
      s,
      {
        agentId,
        requestId: `goal:${g.nonce}`,
        text: goalPrompt(g, p.continueText),
        trigger: { kind: 'idle' },
      },
      'goal',
      g.id,
    );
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
      pendingSync.length &&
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
    const postSendSync = pendingSync.filter((j) => j.wait === 'post-send-sync');
    if (p.observedUserAt !== agent.lastUserMessageAt || postSendSync.length) {
      const latestIds = pendingSync.length ? await this.bridge.latestUserMessageIds(agent.id) : [];
      const delivered = pendingSync.find((j) => latestIds.includes(j.messageId));
      if (delivered) {
        await this.store.change((s) => {
          for (const item of s.jobs) {
            if (
              item.agentId === agent.id &&
              item.status === 'sent' &&
              (item.id === delivered.id || item.wait === 'post-send-sync')
            ) {
              item.wait = 'sent';
              item.revision++;
            }
          }
          s.policies[agent.id].observedUserAt = agent.lastUserMessageAt;
        });
        return true;
      }
      if (p.observedUserAt === agent.lastUserMessageAt && postSendSync.length) {
        await this.store.change((s) => {
          for (const item of s.jobs) {
            if (
              item.agentId === agent.id &&
              item.status === 'sent' &&
              item.wait === 'post-send-sync'
            ) {
              item.wait = 'sent';
              item.revision++;
            }
          }
        });
        return true;
      }
      await this.store.change((s) => {
        for (const item of s.jobs) {
          if (
            item.agentId === agent.id &&
            item.status === 'sent' &&
            item.wait === 'post-send-sync'
          ) {
            item.wait = 'sent';
            item.revision++;
          }
        }
        this.pause(s, agent.id, 'manual-input');
        s.policies[agent.id].observedUserAt = agent.lastUserMessageAt;
      });
      return false;
    }
    return true;
  }
  ended(event: End) {
    this.fence(event.agent.id);
    return this.serial(async () => {
      const id = event.agent.id;
      if (!event.turnId || !this.store.state.policies[id]) return;
      const key = `${id}:${event.turnId}`;
      if (this.store.state.events.includes(key)) return;
      const agent = await this.bridge.snapshot(id);
      const observed = await this.observe(agent);
      // A user quota schedule can outlive paused continuation; a quota error should still record exhaustion.
      const userQuotaFailure =
        event.outcome.kind === 'failed' &&
        this.store.state.jobs.some(
          (j) =>
            j.agentId === id &&
            queued(j) &&
            !j.paused &&
            j.source === 'user' &&
            j.trigger.kind === 'quota',
        );
      if (!observed && !userQuotaFailure) return;
      const p = this.store.state.policies[id];
      // Observe cancellation even when automatic delivery is off.
      if (event.outcome.kind === 'canceled') {
        await this.store.change((s) => {
          this.remember(s, key);
          this.pause(s, id, 'turn-canceled');
        });
        return;
      }
      if (p.paused && !userQuotaFailure) return;
      const last = this.store.state.jobs
        .filter((j) => j.agentId === id && j.status === 'sent')
        .at(-1);
      const ownsGoal =
        p.goal?.status === 'active' &&
        last?.goalId === p.goal.id &&
        (await this.bridge.latestUserMessageIds(id)).includes(last.messageId);
      let report: ReturnType<typeof parseReport> = null;
      if (event.outcome.kind === 'completed' && ownsGoal) {
        const text = await this.bridge.turnText(id, event.turnId);
        report = text ? parseReport(text, p.goal!.nonce) : null;
      }
      let goalNotification: {
        id: string;
        status: 'completed' | 'blocked' | 'budget';
      } | null = null;
      await this.store.change((s) => {
        this.remember(s, key);
        const policy = s.policies[id];
        if (event.outcome.kind === 'failed') {
          const { message, code } = event.outcome.error;
          const kind = classifyError(message, code);
          const pending = s.jobs.filter((j) => j.agentId === id && queued(j) && !j.paused);
          if (pending.length) {
            if (kind === 'quota') this.holdAfterQuotaFailure(s, id, pending);
            else if (kind !== 'transient') this.pause(s, id, `error-${kind}`);
            else if (!policy.paused) policy.notice = 'queue-already-pending';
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
              ownsGoal ? policy.goal!.id : null,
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
              ownsGoal ? policy.goal!.id : null,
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
          policy.retryCount = 0;
          const g = policy.goal;
          if (!ownsGoal || !g) return;
          if (!report) {
            g.status = 'paused';
            policy.notice = 'goal-report-missing';
            return;
          }
          g.noProgress = report.progress === g.progress ? g.noProgress + 1 : 0;
          g.progress = report.progress;
          g.evidence = report.evidence;
          if (report.status === 'completed' && report.evidence.length) {
            g.status = 'completed';
            goalNotification = { id: g.id, status: 'completed' };
          } else if (report.status !== 'continue' || g.noProgress >= 2) {
            g.status = 'blocked';
            policy.notice = 'goal-needs-review';
            goalNotification = { id: g.id, status: 'blocked' };
          } else if (this.enqueueGoal(s, id, policy) === 'budget') {
            goalNotification = { id: g.id, status: 'budget' };
          }
        }
      });
      if (goalNotification) this.notifyGoal(id, goalNotification);
    });
  }
  private notifyGoal(
    agentId: string,
    goal: { id: string; status: 'completed' | 'blocked' | 'budget' },
  ) {
    this.notifier?.notify({
      title:
        goal.status === 'completed'
          ? 'Goal reported completed'
          : goal.status === 'budget'
            ? 'Goal reached its limit'
            : 'Goal needs attention',
      body: 'Open the conversation to review the result.',
      key: `evo-goal:${goal.id}:${goal.status}`,
      open: { type: 'agent', agentId },
      data: { agentId, goalId: goal.id, status: goal.status },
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
      agentId: job.agentId,
      providerKey: providerKey(agent),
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
      if (this.store.state.jobs.some((j) => queued(j) && j.expiresAt <= now)) {
        await this.store.change((s) => {
          for (const j of s.jobs) {
            if (!queued(j) || j.expiresAt > now) continue;
            j.status = 'expired';
            j.wait = 'expired';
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
        ...new Set([
          ...this.store.state.jobs
            .filter((j) => needsSchedulerCheck(j, now) && (this.nextCheckAt.get(j.id) ?? 0) <= now)
            .map((j) => j.agentId),
          ...Object.entries(this.store.state.policies)
            .filter(([, p]) => p.goal?.status === 'active')
            .map(([id]) => id),
        ]),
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
        const latestIds = await this.bridge.latestUserMessageIds(id);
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
            if (latestIds.includes(unknown.messageId)) {
              policy.observedUserAt = agent.lastUserMessageAt;
            }
          }
        });
        this.nextCheckAt.delete(unknown.id);
        this.unknownAttempts.delete(unknown.id);
        this.unknownRejected.delete(unknown.id);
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
        this.unknownAttempts.delete(unknown.id);
        this.unknownRejected.delete(unknown.id);
        this.notifiedUnknown.delete(unknown.id);
        return;
      }
      if (agent.archivedAt || agent.internal) {
        await this.store.change((s) => this.pause(s, id, 'archived'));
        this.nextCheckAt.set(unknown.id, this.now() + 60_000);
        return;
      }
      if (this.unknownRejected.has(unknown.id)) {
        this.nextCheckAt.set(unknown.id, this.now() + 60_000);
        return;
      }
      if (
        agent.activeTurn !== null ||
        agent.status === 'running' ||
        agent.status === 'initializing'
      ) {
        this.nextCheckAt.set(unknown.id, this.now() + 5_000);
        return;
      }
      const attempts = (this.unknownAttempts.get(unknown.id) ?? 0) + 1;
      if (attempts <= 3) {
        this.unknownAttempts.set(unknown.id, attempts);
        await this.store.change((s) => {
          const j = s.jobs.find((j) => j.id === unknown.id)!;
          j.status = 'queued';
          j.wait = 'connection-retry';
          j.revision++;
          if (j.goalId && s.policies[id]?.goal && s.policies[id].goal!.turns > 0)
            s.policies[id].goal!.turns--;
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
    const goal = this.store.state.policies[id]?.goal;
    if (goal?.status === 'active' && goal.expiresAt <= this.now()) {
      await this.store.change((s) => {
        s.policies[id].goal!.status = 'budget';
        this.cancelAuto(s, id);
      });
      this.notifyGoal(id, { id: goal.id, status: 'budget' });
    }
    const p = this.store.state.policies[id];
    if (!p || agent.archivedAt || agent.internal) return;
    const first = this.store.state.jobs.find((j) => j.agentId === id && queued(j) && !j.paused);
    // Explicit deadlines must not wait behind idle, quota or later-timed messages.
    // Preserve queue order among ready deadlines; other work retains FIFO semantics.
    let job =
      this.store.state.jobs.find(
        (j) =>
          j.agentId === id &&
          queued(j) &&
          !j.paused &&
          (j.manual || (p.automatic && !p.paused)) &&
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
    if (job.goalId) {
      const g = p.goal;
      if (
        !g ||
        g.id !== job.goalId ||
        g.status !== 'active' ||
        g.turns >= g.maxTurns ||
        g.expiresAt <= this.now()
      ) {
        let hitBudget = false;
        await this.store.change((s) => {
          this.cancelAuto(s, id);
          if (s.policies[id].goal?.status === 'active') {
            s.policies[id].goal!.status = 'budget';
            hitBudget = true;
          }
        });
        if (hitBudget && g) this.notifyGoal(id, { id: g.id, status: 'budget' });
        return;
      }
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
    if (!p.automatic && !authorized) {
      await this.wait(job.id, 'approval');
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
    const expiresAt =
      job.goalId && p.goal ? Math.min(job.expiresAt, p.goal.expiresAt) : job.expiresAt;
    const allowed = () => !this.stopped && !this.store.fault && current() && this.now() < expiresAt;
    if (!allowed()) return;
    const jobId = job.id;
    await this.store.change((s) => {
      const j = s.jobs.find((j) => j.id === jobId)!;
      const goal = j.goalId ? s.policies[id].goal : null;
      // The exact payload and stable message ID are durable before any send is attempted.
      if (goal && j.source !== 'goal') goal.nonce = randomUUID();
      j.frozenText = goal && j.source !== 'goal' ? goalPrompt(goal, j.text) : j.text;
      j.status = 'dispatching';
      j.wait = 'sending';
      // A concurrent withdrawal still owns this revision if it stops the RPC before submission.
      if (goal) goal.turns++;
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
        j.wait = sendResult?.queued ? 'queued-on-host' : 'sent';
        j.revision++;
      });
      this.connectionWaiting.delete(jobId);
      this.unknownAttempts.delete(jobId);
      this.unknownRejected.delete(jobId);
      this.notifiedUnknown.delete(jobId);
      const after = await this.bridge.snapshot(id);
      const persistenceInitialized =
        agent.persistence === null &&
        after.persistence !== null &&
        after.provider === agent.provider &&
        after.model === agent.model;
      if (
        after.archivedAt ||
        after.internal ||
        (!persistenceInitialized && providerKey(after) !== providerKey(agent))
      ) {
        await this.observe(after);
        return;
      }
      if (persistenceInitialized)
        await this.store.change((s) => {
          s.policies[id].providerKey = providerKey(after);
        });
      if (sendResult?.queued) {
        // Admission to the host queue does not own another client's intervening input.
        await this.observe(after);
        return;
      }
      if (!(await this.bridge.latestUserMessageIds(id)).includes(job.messageId)) {
        await this.store.change((s) => this.pause(s, id, 'session-changed'));
        return;
      }
      await this.store.change((s) => {
        s.policies[id].observedUserAt = after.lastUserMessageAt;
      });
    } catch (error) {
      let notifyUnknown = false;
      await this.store.change((s) => {
        const j = s.jobs.find((j) => j.id === jobId)!;
        if (j.status === 'sent') {
          if (j.wait !== 'queued-on-host') {
            j.wait = 'post-send-sync';
            j.revision++;
          }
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
          if (j.goalId && s.policies[id].goal) s.policies[id].goal!.turns--;
        } else if (error instanceof SendRejected) {
          j.status = 'unknown';
          j.wait = 'outcome-unknown';
          this.unknownRejected.add(jobId);
          this.nextCheckAt.set(jobId, this.now() + 60_000);
          notifyUnknown = !this.notifiedUnknown.has(jobId);
          if (notifyUnknown) this.notifiedUnknown.add(jobId);
        } else {
          j.status = 'unknown';
          j.wait = 'outcome-unknown';
          this.nextCheckAt.set(jobId, this.now() + 5_000);
          this.markReconnecting();
          if ((this.unknownAttempts.get(jobId) ?? 0) >= 3 && !this.notifiedUnknown.has(jobId)) {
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
