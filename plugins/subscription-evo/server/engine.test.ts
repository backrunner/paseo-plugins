import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { PluginHookPayload } from '@getpaseo/plugin/server';
import { Engine } from './engine';
import { Store } from './store';
import {
  PreconditionChanged,
  QuotaLookupError,
  SendNotStarted,
  SendRejected,
  canSend,
  type DeliveryMode,
  type Agent,
  type Bridge,
} from './bridge';
import type { Notifier } from './usage';
import { freshPolicy, State, type Policy, type Trigger } from '../shared/model';
import { policy as policyRpc, submit as submitRpc, revise as reviseRpc } from '../shared/contracts';
import type { QuotaReport } from '../shared/policy';

/** No sockets, real provider, Paseo home, or child process is used by this fixture. */
class SimulatedDaemon implements Bridge {
  readonly serverId = 'simulated-daemon';
  async launchWorkspace() {
    return null;
  }
  async createScheduledAgent() {
    throw new Error('No scheduled conversation in this fixture');
  }
  async confirmScheduledAgent() {
    return false;
  }
  agent: Agent = {
    id: 'agent-1',
    provider: 'codex',
    model: 'test',
    persistence: null,
    lastUserMessageAt: null,
    pendingPermissions: [],
    status: 'idle',
    activeTurn: null,
    archivedAt: null,
    cwd: '/fixture',
    internal: false,
    createdAt: '2026-11-15T00:00Z',
    updatedAt: '2026-11-15T00:00Z',
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
      supportsRewindConversation: false,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
    },
    currentModeId: null,
    availableModes: [],
    title: null,
    labels: {},
  };
  sent: { id: string; text: string }[] = [];
  reports: QuotaReport[] = [];
  latest = '';
  sendError = false;
  sendQueued = false;
  snapshotError = false;
  usageCalls = 0;
  beforeSend: (() => void) | null = null;
  afterSend: (() => void) | null = null;
  onSnapshot: (() => Promise<void>) | null = null;
  closed = false;
  constructor(readonly clock: () => number) {}
  async snapshot() {
    if (this.snapshotError) throw new Error('Disconnected');
    await this.onSnapshot?.();
    return structuredClone(this.agent);
  }
  async usage() {
    this.usageCalls++;
    return structuredClone(this.reports);
  }
  async hasMessage(_agentId: string, id: string) {
    return this.sent.some((s) => s.id === id);
  }
  async userMessageIds() {
    const latest = this.latest ? [this.latest] : [];
    const recent = this.sent
      .slice(0, this.sent.findIndex((m) => m.id === this.latest) + 1)
      .map((m) => m.id);
    return { latest, recent };
  }
  async send(
    _agentId: string,
    text: string,
    id: string,
    expected: Agent,
    allowed: () => boolean,
    mode: DeliveryMode = 'idle',
  ): ReturnType<Bridge['send']> {
    this.beforeSend?.();
    if (!allowed() || !canSend(expected, this.agent, mode)) throw new PreconditionChanged();
    if (!this.sent.some((s) => s.id === id)) this.sent.push({ id, text });
    if (!this.sendQueued) {
      this.latest = id;
      this.agent.lastUserMessageAt = new Date(this.clock()).toISOString();
    }
    this.agent.status = 'running';
    this.afterSend?.();
    if (this.sendError) throw new Error('Response lost after acceptance');
    return { queued: this.sendQueued };
  }
  async close() {
    this.closed = true;
  }
  quota(remaining: number, id = 'account-1') {
    this.reports = [
      { id, fetchedAt: this.clock(), available: true, windows: [{ id: 'weekly', remaining }] },
    ];
  }
}
async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'evo-simulation-'));
  let clock = Date.parse('2026-11-15T00:00Z');
  const store = new Store(directory);
  await store.open();
  const daemon = new SimulatedDaemon(() => clock);
  const notifications: Array<Parameters<Notifier['notify']>[0]> = [];
  const notifier: Notifier = {
    notify(input) {
      notifications.push(structuredClone(input));
    },
  };
  let engine = new Engine(
    store,
    daemon,
    () => clock,
    () => 0.5,
    notifier,
  );
  t.after(async () => {
    await engine.stop();
    await rm(directory, { recursive: true, force: true });
  });
  const id = daemon.agent.id;
  const add = (
    trigger: Trigger = { kind: 'idle' },
    text = 'hello',
    requestId: string = randomUUID(),
  ) => engine.add({ agentId: id, trigger, text, requestId, allowDelivery: true });
  const schedule = (text: string, at = clock + 1000) =>
    engine.add({
      allowDelivery: true,
      agentId: id,
      requestId: randomUUID(),
      text,
      trigger: { kind: 'at', at },
    });
  const policy = (values: Partial<Policy> = {}) =>
    engine.save({
      agentId: id,
      revision: store.state.revision,
      values: policyRpc.input.shape.values.parse({
        ...(store.state.policies[id] ?? freshPolicy()),
        nativeGoalOff: true,
        ...values,
      }),
    });
  const ready = async () => {
    await engine.tick();
    clock += 5000;
    await engine.tick();
  };
  const end = async (
    kind: 'completed' | 'failed' | 'canceled',
    message = '503 overloaded',
    turnId: string = randomUUID(),
  ) => {
    daemon.agent.status = kind === 'failed' ? 'error' : 'idle';
    const outcome =
      kind === 'failed'
        ? { kind, error: { message } }
        : kind === 'canceled'
          ? { kind, reason: 'user' }
          : { kind };
    await engine.ended({
      agent: { id, provider: 'codex' },
      turnId,
      outcome,
    } as PluginHookPayload<'agent.turn.after'>);
    return turnId;
  };
  return {
    store,
    daemon,
    directory,
    notifications,
    get engine() {
      return engine;
    },
    id,
    add,
    schedule,
    policy,
    ready,
    end,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    restart: async (
      random: () => number = () => {
        throw new Error('Delay must not be sampled twice');
      },
    ) => {
      await engine.stop();
      const next = new Store(directory);
      await next.open();
      engine = new Engine(next, daemon, () => clock, random, notifier);
      return next;
    },
  };
}

test('scheduling queues one message atomically, keeps automation off and deduplicates requests', async (t) => {
  const f = await fixture(t);
  const input = {
    agentId: f.id,
    text: 'scheduled once',
    allowDelivery: true,
    requestId: 'schedule-1',
    trigger: { kind: 'at' as const, at: f.now() + 60_000 },
  };
  const created = await f.engine.add(input);
  assert.equal(f.store.state.policies[f.id]!.automatic, false);
  assert.equal(f.store.state.policies[f.id]!.retry, false);
  assert.equal(f.store.state.policies[f.id]!.quotaResume, false);
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.deepEqual(await f.engine.add(input), created);
  assert.equal(f.store.state.jobs.length, 1);
  await assert.rejects(f.engine.add({ ...input, text: 'different' }), /different content/);
  f.advance(60_000);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.daemon.sent[0]!.text, input.text);
  await f.end('completed');
  assert.equal(f.store.state.policies[f.id]!.automatic, false);
});

test('legacy queue-only, policy-controlled and explicitly scheduled requests retain their authorizations after reload', async (t) => {
  const f = await fixture(t);
  const trigger = { kind: 'at' as const, at: f.now() + 1000 };
  const held = submitRpc.input.parse({
    agentId: f.id,
    requestId: 'held',
    text: 'held',
    trigger,
    allowDelivery: false,
  });
  const heldJob = await f.engine.add(held);
  await f.engine.add({ agentId: f.id, requestId: 'policy', text: 'policy', trigger });
  await f.schedule('scheduled', trigger.at);
  const store = await f.restart();
  f.advance(1000);
  await f.engine.tick();
  await f.engine.tick();
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['scheduled'],
  );
  const job = store.state.jobs.find((j) => j.id === heldJob.id)!;
  assert.ok(job.paused);
  const edit = reviseRpc.input.parse({
    agentId: f.id,
    id: job.id,
    requestId: 'save-held',
    revision: job.revision,
    action: 'edit',
    text: 'held edit',
    trigger,
    allowDelivery: false,
  });
  await f.engine.revise(edit);
  await f.engine.save({
    agentId: f.id,
    revision: store.state.revision,
    values: policyRpc.input.shape.values.parse({ automatic: true, nativeGoalOff: true }),
  });
  await f.engine.tick();
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['scheduled', 'policy'],
  );
  const revised = store.state.jobs.find((j) => j.id === heldJob.id)!;
  assert.equal(revised.status, 'queued');
  assert.equal(revised.paused, true);
  await f.engine.revise({
    ...edit,
    requestId: 'authorize',
    revision: revised.revision,
    allowDelivery: true,
  });
  await f.engine.tick();
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['scheduled', 'policy', 'held edit'],
  );
});

test('queued messages follow strict FIFO when waiting for idle', async (t) => {
  const f = await fixture(t);
  const first = await f.add({ kind: 'at', at: f.now() + 60_000 });
  await f.add();
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  f.advance(60_000);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.store.state.jobs.find((j) => j.id === first.id)?.status, 'sent');
  await f.engine.tick();
  assert.equal(f.daemon.sent.length, 1, 'Never interrupt a running turn');
});

test('a timed message sends on the first due tick while a turn is active, exactly once', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    text: 'on time',
    requestId: 'at',
    trigger: { kind: 'at', at: f.now() + 60_000 },
  });
  f.daemon.agent.status = 'running';
  f.daemon.agent.activeTurn = { turnId: 'running', startedAt: null };
  f.advance(59_999);
  await f.engine.tick();
  assert.equal(f.daemon.sent.length, 0);
  f.advance(1);
  await f.engine.tick();
  assert.deepEqual(
    f.daemon.sent.map((s) => s.text),
    ['on time'],
  );
  await f.engine.tick();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.store.state.policies[f.id].automatic, false);
});

test('ready timed messages bypass a quota, idle or later deadline at the queue head', async (t) => {
  for (const kind of ['quota', 'idle', 'later'] as const) {
    const f = await fixture(t);
    const trigger: Trigger =
      kind === 'quota'
        ? { kind: 'quota', delay: { min: 2, max: 5 } }
        : kind === 'later'
          ? { kind: 'at', at: f.now() + 120_000 }
          : { kind: 'idle' };
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      text: 'head',
      requestId: 'head',
      trigger,
    });
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      text: 'deadline',
      requestId: 'at',
      trigger: { kind: 'at', at: f.now() + 60_000 },
    });
    f.daemon.agent.status = 'running';
    f.advance(60_000);
    await f.engine.tick();
    assert.deepEqual(
      f.daemon.sent.map((s) => s.text),
      ['deadline'],
      kind,
    );
    assert.equal(f.store.state.jobs[0].status, 'queued', kind);
  }
});

test('manual input, closing and cancellation preserve a scheduled deadline while pausing continuation', async (t) => {
  for (const event of ['input', 'close', 'cancel'] as const) {
    const f = await fixture(t);
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      text: 'deadline',
      requestId: 'at',
      trigger: { kind: 'at', at: f.now() + 60_000 },
    });
    if (event === 'input') f.daemon.agent.lastUserMessageAt = new Date(f.now() + 1).toISOString();
    if (event === 'close') await f.engine.pauseAgent(f.id, 'session-closed');
    if (event === 'cancel') await f.end('canceled');
    f.advance(60_000);
    await f.engine.tick();
    assert.deepEqual(
      f.daemon.sent.map((s) => s.text),
      ['deadline'],
      event,
    );
    assert.equal(f.store.state.policies[f.id].paused, true, 'Continuation remains paused');
  }
});

test('an earlier Claude quota failure preserves a fixed deadline across reload and sends just once', async (t) => {
  const f = await fixture(t);
  const at = f.now() + 3_600_000;
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'deadline',
    text: 'scheduled',
    trigger: { kind: 'at', at },
  });
  await f.end('failed', "You've hit your 5-hour limit · resets 6:40am (Asia/Singapore)");
  assert.equal(f.store.state.policies[f.id].notice, 'error-quota');
  assert.equal(f.store.state.policies[f.id].quotaResume, false);
  assert.equal(f.store.state.jobs[0].dueAt, at);
  const reopened = await f.restart();
  let snapshots = 0;
  f.daemon.onSnapshot = async () => {
    snapshots++;
  };
  for (let i = 0; i < 20; i++) {
    f.advance(2500);
    await f.engine.tick();
  }
  assert.equal(snapshots, 0, 'No host polling while waiting for a fixed time');
  f.advance(at - f.now());
  await f.engine.tick();
  await f.engine.tick();
  assert.deepEqual(
    f.daemon.sent.map((s) => s.text),
    ['scheduled'],
  );
  assert.equal(reopened.state.jobs[0].status, 'sent');
  assert.equal(f.daemon.usageCalls, 0);
});

test('unsafe failures pause continuation without introducing job pause', async (t) => {
  for (const [message, reason] of [
    ['401 unauthorized', 'error-auth'],
    ['context window exceeded', 'error-context'],
    ['HTTP 429', 'error-unknown'],
  ]) {
    const f = await fixture(t);
    await f.policy({ automatic: true, retry: true });
    await f.end('failed', message);
    assert.equal(f.store.state.policies[f.id].paused, true);
    assert.equal(f.store.state.policies[f.id].notice, reason);
    assert.equal(f.store.state.jobs.length, 0);
  }
});

test('timed delivery respects withdrawal, permission and provider availability checks', async (t) => {
  for (const hold of ['withdraw', 'permission', 'unavailable'] as const) {
    const f = await fixture(t);
    const { id } = await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      text: 'deadline',
      requestId: 'at',
      trigger: { kind: 'at', at: f.now() + 60_000 },
    });
    if (hold === 'withdraw')
      await f.engine.edit({ agentId: f.id, id, revision: 0, action: 'withdraw' });
    if (hold === 'permission') {
      await f.engine.pauseAgent(f.id, 'permission');
      f.daemon.agent.pendingPermissions = [{ id: 'p' }] as Agent['pendingPermissions'];
    }
    if (hold === 'unavailable') f.daemon.agent.providerUnavailable = true;
    f.advance(60_000);
    await f.engine.tick();
    assert.equal(f.daemon.sent.length, 0, hold);
    if (hold === 'permission') {
      f.daemon.agent.pendingPermissions = [];
      await f.engine.tick();
      assert.equal(f.daemon.sent.length, 1, 'Permission resolution releases the deadline');
    }
  }
});

test('saving continuation settings with automatic off does not revoke a scheduled message', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    text: 'deadline',
    requestId: 'at',
    trigger: { kind: 'at', at: f.now() + 60_000 },
  });
  await f.policy({ automatic: false });
  f.advance(60_000);
  await f.engine.tick();
  assert.equal(f.daemon.sent.length, 1);
});

test('a due deadline survives reload and sends while the conversation is running', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    text: 'deadline',
    requestId: 'at',
    trigger: { kind: 'at', at: f.now() + 60_000 },
  });
  const next = await f.restart();
  f.daemon.agent.status = 'running';
  f.advance(60_000);
  await f.engine.tick();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(next.state.jobs[0].status, 'sent');
});

test('a failure before the send RPC backs off and retries the original message ID', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'deadline',
    text: 'scheduled',
    trigger: { kind: 'at', at: f.now() + 1000 },
  });
  const send = f.daemon.send.bind(f.daemon);
  const attempts: string[] = [];
  f.daemon.send = async (...args) => {
    attempts.push(args[2]);
    if (attempts.length === 1) throw new SendNotStarted();
    return send(...args);
  };
  f.advance(1000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].wait, 'connection-retry');
  f.advance(29_999);
  await f.engine.tick();
  assert.equal(attempts.length, 1);
  f.advance(1);
  await f.engine.tick();
  await f.engine.tick();
  assert.deepEqual(attempts, Array(2).fill(f.store.state.jobs[0].messageId));
  assert.equal(f.daemon.sent.length, 1);
});

test('a rejected send checks history at most once per minute, even with a second due message', async (t) => {
  const f = await fixture(t);
  for (const text of ['first', 'second'])
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      requestId: text,
      text,
      trigger: { kind: 'at', at: f.now() + 1000 },
    });
  let reads = 0;
  f.daemon.hasMessage = async () => ++reads === 2;
  const origSend = f.daemon.send.bind(f.daemon);
  f.daemon.send = async (...args) => {
    await origSend(...args);
    throw new SendRejected('rejected by host');
  };
  f.advance(1000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].status, 'unknown');
  await f.engine.tick();
  assert.equal(reads, 0);
  f.advance(60_000);
  await f.engine.tick();
  assert.equal(reads, 1);
  f.advance(59_999);
  await f.engine.tick();
  assert.equal(reads, 1);
  f.advance(1);
  await f.engine.tick();
  assert.equal(reads, 2);
  assert.equal(f.store.state.jobs[0].status, 'sent');
  assert.equal(f.daemon.sent.length, 1);
});

test('mid-send disconnect auto-retries with the same messageId when undelivered', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'drop-1',
    text: 'retry me',
    trigger: { kind: 'at', at: f.now() + 1000 },
  });
  const attempts: string[] = [];
  let failOnce = true;
  const origSend = f.daemon.send.bind(f.daemon);
  f.daemon.send = async (...args) => {
    attempts.push(args[2]);
    if (failOnce) {
      failOnce = false;
      throw new Error('socket closed mid-send');
    }
    return origSend(...args);
  };
  f.advance(1000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].status, 'unknown');
  assert.equal(f.store.state.policies[f.id].paused, false);
  // After 5s, history confirms undelivered and idle, so it requeues with the same messageId.
  f.advance(5_000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].status, 'queued');
  assert.equal(f.store.state.jobs[0].wait, 'connection-retry');
  // Next tick delivers using the exact same messageId.
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].status, 'sent');
  assert.deepEqual(attempts, [f.store.state.jobs[0].messageId, f.store.state.jobs[0].messageId]);
  assert.equal(f.daemon.sent.length, 1);
});

test('host disconnect marks reconnecting without fatal error and wakes queued messages immediately on reconnect', async (t) => {
  const f = await fixture(t);
  let down = false;
  (f.daemon as unknown as Bridge).probe = async () => {
    if (down) throw new Error('ECONNREFUSED');
  };
  const origSend = f.daemon.send.bind(f.daemon);
  f.daemon.send = async (...args) => {
    if (down) throw new SendNotStarted('Writer unavailable');
    return origSend(...args);
  };
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'reconnect-wake',
    text: 'deliver after reconnect',
    trigger: { kind: 'at', at: f.now() + 1000 },
  });
  down = true;
  f.advance(1000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].wait, 'connection-retry');
  const origSnapshot = f.daemon.snapshot.bind(f.daemon);
  f.daemon.snapshot = async () => {
    if (down) throw new Error('ECONNREFUSED');
    return origSnapshot();
  };
  f.advance(30_000);
  await f.engine.tick();
  assert.equal(f.engine.reconnecting, true);
  assert.equal(f.engine.error, null);
  // Host recovers after just 2s and delivers immediately.
  down = false;
  f.advance(2_000);
  await f.engine.tick();
  assert.equal(f.engine.reconnecting, false);
  assert.equal(f.engine.error, null);
  assert.equal(f.store.state.jobs[0].status, 'sent');
  assert.equal(f.daemon.sent.length, 1);
});

test('post-send snapshot disconnect reconciles automatically on reconnect without pausing continuation', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.policy({ automatic: true });
  const origSnapshot = f.daemon.snapshot.bind(f.daemon);
  let failNextSnapshot = false;
  f.daemon.snapshot = async () => {
    if (failNextSnapshot) {
      failNextSnapshot = false;
      throw new Error('socket closed');
    }
    return origSnapshot();
  };
  const origSend = f.daemon.send.bind(f.daemon);
  f.daemon.send = async (...args) => {
    const res = await origSend(...args);
    failNextSnapshot = true;
    return res;
  };
  await f.ready();
  assert.equal(f.store.state.jobs[0].status, 'sent');
  assert.equal(f.store.state.jobs[0].wait, 'post-send-sync');
  assert.equal(f.store.state.policies[f.id].paused, false);
  assert.equal(f.engine.reconnecting, true);
  assert.equal(f.engine.error, null);
  // Reconnect reconciles observedUserAt cleanly without pausing.
  f.advance(2_000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].wait, 'sent');
  assert.equal(f.store.state.policies[f.id].paused, false);
  assert.equal(f.engine.reconnecting, false);
});

test('an uncertain timed send blocks later deadlines without automatically resending', async (t) => {
  const f = await fixture(t);
  for (const text of ['first', 'second'])
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      text,
      requestId: text,
      trigger: { kind: 'at', at: f.now() + 60_000 },
    });
  f.daemon.sendError = true;
  f.daemon.hasMessage = async () => false;
  f.advance(60_000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].status, 'unknown');
  await f.engine.tick();
  await f.engine.tick();
  assert.deepEqual(
    f.daemon.sent.map((s) => s.text),
    ['first'],
  );
  assert.equal(f.store.state.jobs[1].status, 'queued');
});

test('withdrawing during a due deadline check revokes delivery before dispatch', async (t) => {
  const f = await fixture(t);
  const { id } = await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    text: 'deadline',
    requestId: 'at',
    trigger: { kind: 'at', at: f.now() + 60_000 },
  });
  f.advance(60_000);
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>((r) => {
    entered = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.daemon.onSnapshot = async () => {
    entered();
    await gate;
  };
  const tick = f.engine.tick();
  await reached;
  const withdrawal = f.engine.edit({ agentId: f.id, id, revision: 0, action: 'withdraw' });
  release();
  await tick;
  await withdrawal;
  f.daemon.onSnapshot = null;
  await f.engine.tick();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].status, 'canceled');
});

test('submission distinguishes rejection before a write from uncertain storage failures', async (t) => {
  const f = await fixture(t);
  const input = {
    agentId: f.id,
    text: 'review',
    requestId: 'review-request',
    trigger: { kind: 'at' as const, at: f.now() - 1 },
  };
  assert.ok('rejected' in (await f.engine.submit(input)));
  assert.equal(f.store.state.jobs.length, 0);
  f.daemon.snapshotError = true;
  assert.ok('rejected' in (await f.engine.submit({ ...input, trigger: { kind: 'idle' } })));
  assert.equal(f.store.state.jobs.length, 0);
  f.daemon.snapshotError = false;
  f.store.fault = 'uncertain write';
  await assert.rejects(f.engine.submit({ ...input, trigger: { kind: 'idle' } }), /uncertain write/);
});

test('all automation defaults off and events from existing unmanaged sessions remain inert', async (t) => {
  const f = await fixture(t);
  const defaults = freshPolicy();
  assert.equal(defaults.automatic, false);
  assert.equal(defaults.retry, false);
  assert.equal(defaults.quotaResume, false);
  for (const message of ['503 overloaded', 'usage limit reached']) {
    await f.end('failed', message);
    await f.ready();
  }
  assert.deepEqual(f.store.state.policies, {});
  assert.equal(f.store.state.jobs.length, 0);
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.daemon.usageCalls, 0);
});

test('disabled legacy triggers neither enqueue continuations nor add quota waits to deadlines', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: false, retry: true, quotaResume: true });
  await f.end('failed');
  await f.end('failed', 'quota exhausted');
  assert.equal(f.store.state.jobs.length, 0);
  await f.schedule('authorized deadline');
  await f.end('failed', 'quota exhausted');
  assert.equal(f.store.state.jobs[0].quotaHold, false);
  assert.equal(f.store.state.policies[f.id].retryCount, 0);
  f.advance(1000);
  await f.engine.tick();
  assert.equal(f.daemon.sent[0]?.text, 'authorized deadline');
  assert.equal(f.daemon.usageCalls, 0);
});

test('turning off a trigger cancels its queued continuation without canceling user messages', async (t) => {
  for (const source of ['retry', 'quota'] as const) {
    const f = await fixture(t);
    await f.policy({ automatic: true, retry: true, quotaResume: true });
    await f.end('failed', source === 'quota' ? 'quota exhausted' : '503 overloaded');
    assert.equal(f.store.state.jobs[0].source, source);
    await f.add({ kind: 'idle' }, 'user message');
    await f.policy({ retry: source !== 'retry', quotaResume: source !== 'quota' });
    assert.equal(f.store.state.jobs[0].status, 'canceled');
    assert.equal(f.store.state.jobs[1].status, 'queued');
    await f.policy({ automatic: false });
    await f.policy({ automatic: true, retry: true, quotaResume: true });
    f.advance(300_000);
    await f.ready();
    assert.deepEqual(
      f.daemon.sent.map((m) => m.text),
      ['user message'],
    );
    assert.equal(f.daemon.usageCalls, 0);
  }
});

test('stale automatic jobs cannot block user schedules or return on re-enabling', async (t) => {
  for (const action of ['tick', 'enable', 'disable'] as const) {
    const f = await fixture(t);
    await f.policy({ automatic: true, retry: true });
    await f.end('failed');
    await f.add({ kind: 'idle' }, 'authorized');
    if (action === 'disable') await f.policy({ automatic: false });
    else {
      await f.store.change((s) => {
        s.policies[f.id].automatic = false;
      });
      if (action === 'enable') await f.policy({ automatic: true });
    }
    f.advance(40_000);
    await f.ready();
    assert.equal(f.store.state.jobs[0].status, 'canceled', action);
    assert.deepEqual(
      f.daemon.sent.map((m) => m.text),
      ['authorized'],
      action,
    );
  }
});

test('paused edits keep the reason and explicit resume renews the budget without replaying the failed turn', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.policy({ automatic: true, retry: true, nativeGoalOff: false }), /goal/);
  await f.policy({ automatic: true, retry: true, maxRetries: 1 });
  await f.end('failed');
  f.advance(40_000);
  await f.ready();
  await f.end('failed');
  await f.policy({ continueText: 'try again' });
  const paused = f.store.state.policies[f.id];
  assert.equal(paused.paused, true);
  assert.equal(paused.notice, 'retry-budget');
  assert.equal(paused.retryCount, 1);
  await f.policy({ paused: false });
  assert.equal(f.store.state.policies[f.id].notice, '');
  assert.equal(f.store.state.policies[f.id].retryCount, 0);
  await f.ready();
  assert.equal(f.store.state.jobs.length, 1);
  await f.end('failed');
  assert.equal(f.store.state.jobs[1].text, 'try again');
  assert.equal(f.store.state.jobs[1].status, 'queued');
});

test('scheduled time condition is preserved until due', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'at', at: f.now() + 60_000 });
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  f.advance(60_000);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
});

test('idempotent adds, conflicting requests and stale edits', async (t) => {
  const f = await fixture(t);
  const first = await f.add({ kind: 'idle' }, 'one', 'request');
  assert.deepEqual(await f.add({ kind: 'idle' }, 'one', 'request'), first);
  await assert.rejects(f.add({ kind: 'idle' }, 'two', 'request'), /different content/);
  await f.engine.edit({
    agentId: f.id,
    id: first.id,
    revision: 0,
    allowDelivery: true,
    action: 'edit',
    text: 'updated',
  });
  await assert.rejects(
    f.engine.edit({ agentId: f.id, id: first.id, revision: 0, action: 'cancel' }),
    /changed/,
  );
  assert.equal(f.store.state.jobs.length, 1);
});

test('quota schedules survive input, closing, cancellation, permissions and settings changes', async (t) => {
  for (const event of ['input', 'close', 'cancel', 'permission', 'settings'] as const) {
    const f = await fixture(t);
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      text: 'after recovery',
      requestId: 'quota',
      trigger: { kind: 'quota', delay: { min: 1, max: 1 } },
    });
    f.daemon.quota(0);
    await f.engine.tick();
    if (event === 'input' || event === 'settings') {
      f.daemon.agent.lastUserMessageAt = new Date(f.now() + 1).toISOString();
      await f.engine.tick();
    }
    if (event === 'close') await f.engine.pauseAgent(f.id, 'session-closed');
    if (event === 'cancel') await f.end('canceled');
    if (event === 'permission') {
      await f.engine.pauseAgent(f.id, 'permission');
      f.daemon.agent.pendingPermissions = [{ id: 'p' }] as Agent['pendingPermissions'];
    }
    if (event === 'settings') await f.policy({ automatic: false });
    f.advance(60_000);
    f.daemon.quota(80);
    await f.engine.tick();
    assert.equal(f.store.state.jobs[0].dueAt, f.now() + 60_000, event);
    assert.equal(f.daemon.sent.length, 0, event);
    f.advance(60_000);
    f.daemon.quota(80);
    if (event === 'permission') {
      await f.ready();
      assert.equal(f.daemon.sent.length, 0, 'Pending permission still blocks sending');
      f.daemon.agent.pendingPermissions = [];
    }
    f.daemon.agent.status = 'running';
    await f.ready();
    assert.equal(f.daemon.sent.length, 0, 'Quota schedules still wait for idle');
    f.daemon.agent.status = 'idle';
    await f.ready();
    await f.ready();
    assert.deepEqual(
      f.daemon.sent.map((s) => s.text),
      ['after recovery'],
      event,
    );
    assert.equal(f.store.state.policies[f.id].paused, true, 'Continuation remains paused');
    assert.equal(f.store.state.policies[f.id].automatic, false);
  }
});

test('quota schedules respect withdrawal while continuation pauses on auth failures', async (t) => {
  const f = await fixture(t);
  const { id } = await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    text: 'after recovery',
    requestId: 'quota',
    trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
  });
  await f.engine.edit({ agentId: f.id, id, revision: 0, action: 'withdraw' });
  f.daemon.quota(80);
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].status, 'canceled');
});

test('a quota failure preserves a user quota schedule with automatic quota resumption disabled', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'quota',
    text: 'resume this',
    trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
  });
  await f.end('failed', 'usage limit reached');
  assert.equal(f.store.state.jobs[0].sawExhausted, true);
  assert.equal(f.store.state.policies[f.id].paused, false);
  f.daemon.quota(80);
  await f.ready();
  assert.deepEqual(
    f.daemon.sent.map((s) => s.text),
    ['resume this'],
  );
  assert.equal(f.store.state.jobs.length, 1);
  assert.equal(f.store.state.policies[f.id].quotaResume, false);
  assert.equal(f.store.state.policies[f.id].retryCount, 0);
});

test('mixed time and quota schedules keep their own triggers while continuation pauses', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'idle' }, 'idle');
  await f.policy({ automatic: true, quotaResume: false });
  const at = f.now() + 60_000;
  for (const trigger of [
    { kind: 'at', at },
    { kind: 'quota', delay: { min: 0, max: 0 } },
  ] as const)
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      requestId: trigger.kind,
      text: trigger.kind,
      trigger,
    });
  await f.end('failed', 'Usage limit reached');
  const [, deadline, quota] = f.store.state.jobs;
  assert.equal(f.store.state.policies[f.id].paused, true);
  assert.equal(deadline.dueAt, at);
  assert.equal(quota.quotaHold, true);
  f.daemon.agent.status = 'running';
  f.advance(60_000);
  await f.ready();
  assert.deepEqual(
    f.daemon.sent.map((s) => s.text),
    ['at'],
  );
});

test('a first positive quota observation starts the user delay and survives reload without resampling', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'quota',
    text: 'already recovered',
    trigger: { kind: 'quota', delay: { min: 2, max: 4 } },
  });
  f.daemon.quota(80);
  await f.engine.tick();
  const due = f.now() + 180_000;
  assert.equal(f.store.state.jobs[0].dueAt, due);
  const next = await f.restart();
  f.advance(180_000);
  f.daemon.quota(80);
  await f.ready();
  assert.equal(next.state.jobs[0].dueAt, due);
  assert.equal(next.state.jobs[0].sampledDelayMs, 180_000);
  assert.equal(f.daemon.sent.length, 1);
});

test('quota checks give every waiting session a turn within the same global rate limit', async (t) => {
  const f = await fixture(t);
  const ids = Array.from({ length: 14 }, (_, i) => `quota-${i}`);
  const snapshot = f.daemon.snapshot.bind(f.daemon);
  f.daemon.snapshot = async (id = f.id) => ({ ...(await snapshot()), id });
  const reads: { id: string; at: number }[] = [];
  f.daemon.usage = async (id = f.id) => {
    reads.push({ id, at: f.now() });
    f.daemon.quota(id === ids.at(-1) ? 50 : 0);
    return structuredClone(f.daemon.reports);
  };
  for (const agentId of ids)
    await f.engine.add({
      allowDelivery: true,
      agentId,
      requestId: randomUUID(),
      text: agentId,
      trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
    });
  for (let i = 0; i < 2 * ids.length + 1 && !f.daemon.sent.length; i++) {
    await f.engine.tick();
    f.advance(5000);
  }
  assert.equal(new Set(reads.map((r) => r.id)).size, ids.length);
  assert.ok(reads.slice(1).every((r, i) => r.at - reads[i].at >= 5000));
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    [ids.at(-1)],
  );
});

test('rebinding a provider cannot reuse positive quota cached for the previous provider', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'quota',
    text: 'resume',
    trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
  });
  f.daemon.quota(80);
  await f.engine.tick();
  f.daemon.agent.provider = 'claude';
  f.advance(5000);
  f.daemon.quota(0, 'claude-account');
  await f.ready();
  assert.equal(f.daemon.usageCalls, 2);
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].wait, 'quota-exhausted');
});

test('changing models restarts the quota delay from the first fresh report for that model', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 1, max: 1 } });
  f.daemon.quota(80);
  await f.engine.tick();
  f.advance(60_000);
  f.daemon.agent.model = 'new-model';
  f.daemon.quota(75);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].dueAt, f.now() + 60_000);
  assert.equal(f.daemon.sent.length, 0);
});

test('a report fetched during a slow request stays cached for the next background check', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 0, max: 0 } });
  const read = f.daemon.usage.bind(f.daemon);
  f.daemon.usage = async () => {
    f.advance(700);
    f.daemon.quota(0);
    return read();
  };
  await f.engine.tick();
  f.advance(5000);
  await f.engine.tick();
  assert.equal(f.daemon.usageCalls, 1);
  assert.equal(f.store.state.jobs[0].wait, 'quota-exhausted');
});

test('quota requires fresh positive values in every window and persists random delay', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 2, max: 4 } });
  await f.policy({ automatic: true });
  f.daemon.quota(0);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].dueAt, null);
  f.advance(60_000);
  f.daemon.quota(50);
  f.daemon.reports[0].windows.push({ id: 'daily', remaining: 0 });
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].dueAt, null);
  f.advance(60_000);
  f.daemon.quota(50);
  f.daemon.reports[0].windows.push({ id: 'daily', remaining: 50 });
  await f.engine.tick();
  const due = f.store.state.jobs[0].dueAt!;
  assert.equal(due, f.now() + 180_000);
  const nextStore = await f.restart();
  assert.equal(nextStore.state.jobs[0].dueAt, due);
  f.advance(180_000);
  f.daemon.quota(50);
  f.daemon.reports[0].windows.push({ id: 'daily', remaining: 50 });
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(nextStore.state.jobs[0].sampledDelayMs, 180_000);
});

test('quota unknown, stale, and changed account hold delivery without pausing and recover automatically', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 0, max: 0 } });
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].wait, 'quota-unknown');
  // Stale quota holds without sending.
  f.advance(60_000);
  f.daemon.quota(0);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].wait, 'quota-exhausted');
  f.advance(180_000);
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].wait, 'quota-unknown');
  // Changed account holds without sending or pausing the policy.
  f.advance(60_000);
  f.daemon.quota(80, 'other-account');
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].wait, 'quota-account-changed');
  assert.equal(f.store.state.policies[f.id].paused, false);
  // When the original account returns with positive quota, delivery proceeds automatically.
  f.advance(60_000);
  f.daemon.quota(80, 'account-1');
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
});

test('Fable and general weekly limits must recover independently of the five-hour limit', async (t) => {
  const f = await fixture(t);
  f.daemon.agent.provider = 'claude';
  f.daemon.agent.model = 'claude-fable-5-2';
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'fable',
    text: 'continue Fable',
    trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
  });
  const quota = (five: number, week: number, fable: number) => {
    f.daemon.quota(five);
    f.daemon.reports[0].windows = [
      { id: 'five_hour', remaining: five },
      { id: 'weekly', remaining: week },
      { id: 'weekly_model_fable', remaining: fable },
    ];
  };
  for (const limits of [
    [0, 70, 0],
    [90, 70, 0],
    [90, 0, 70],
  ] as const) {
    quota(limits[0], limits[1], limits[2]);
    await f.ready();
    assert.equal(f.store.state.jobs[0].dueAt, null);
    assert.equal(f.daemon.sent.length, 0);
    f.advance(60_000);
  }
  quota(90, 70, 70);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
});

test('a plan with only a weekly limit recovers without inventing a five-hour limit', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'weekly',
    text: 'weekly recovery',
    trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
  });
  f.daemon.quota(0); // This fixture reports only a weekly window.
  await f.ready();
  f.advance(60_000);
  f.daemon.quota(30);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
});

test('missing Fable windows hold delivery across reload and send automatically once all windows recover', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'fable',
    text: 'keep all windows',
    trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
  });
  f.daemon.quota(50);
  f.daemon.reports[0].windows.push({ id: 'weekly_model_fable', remaining: 0 });
  await f.engine.tick();
  const next = await f.restart(() => 0.5); // Recovery has not sampled its first delay yet.
  assert.deepEqual(next.state.jobs[0].quotaWindowIds, ['weekly', 'weekly_model_fable']);
  f.advance(60_000);
  f.daemon.quota(50);
  await f.ready();
  assert.equal(next.state.jobs[0].wait, 'quota-windows-missing');
  assert.equal(f.daemon.sent.length, 0);
  f.advance(60_000);
  f.daemon.reports[0].fetchedAt = f.now();
  f.daemon.reports[0].windows.push({ id: 'weekly_model_fable', remaining: 50 });
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
});

test('changing the quota delay cannot discard a previously observed Fable limit', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'fable',
    text: 'keep quota binding',
    trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
  });
  f.daemon.quota(50);
  f.daemon.reports[0].windows.push({ id: 'weekly_model_fable', remaining: 0 });
  await f.engine.tick();
  const job = f.store.state.jobs[0];
  await f.engine.edit({
    agentId: f.id,
    id: job.id,
    revision: job.revision,
    allowDelivery: true,
    action: 'edit',
    trigger: { kind: 'quota', delay: { min: 1, max: 1 } },
  });
  f.advance(5000);
  f.daemon.quota(50);
  await f.ready();
  assert.equal(f.store.state.jobs[0].wait, 'quota-windows-missing');
  assert.equal(f.daemon.sent.length, 0);
});

test('authentication failures and unavailable quota keep polling without pausing and deliver once recovered', async (t) => {
  for (const problem of ['auth', 'unavailable'] as const) {
    const f = await fixture(t);
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      requestId: 'quota',
      text: 'review login',
      trigger: { kind: 'quota', delay: { min: 0, max: 0 } },
    });
    f.daemon.reports = [
      { id: 'account-1', fetchedAt: f.now(), available: false, problem, windows: [] },
    ];
    await f.ready();
    const job = f.store.state.jobs[0];
    assert.equal(job.status, 'queued');
    assert.equal(job.wait, problem === 'auth' ? 'quota-auth' : 'quota-unknown');
    assert.equal(f.daemon.usageCalls, 1);
    assert.equal(f.daemon.sent.length, 0);
    f.advance(60_000);
    f.daemon.quota(80);
    await f.ready();
    assert.equal(
      f.daemon.usageCalls,
      3,
      'TTL expiry triggers a fresh poll and final pre-dispatch refresh',
    );
    assert.equal(f.daemon.sent.length, 1, 'Delivery proceeds automatically once quota recovers');
  }
});

test('automatically generated quota continuation keeps polling through auth errors and sends when recovered', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, quotaResume: true, delay: { min: 0, max: 0 } });
  await f.end('failed', 'usage limit reached');
  f.daemon.reports = [
    { id: 'account-1', fetchedAt: f.now(), available: false, problem: 'auth', windows: [] },
  ];
  await f.ready();
  assert.equal(f.store.state.jobs[0].source, 'quota');
  assert.equal(f.store.state.jobs[0].status, 'queued');
  assert.equal(f.store.state.jobs[0].wait, 'quota-auth');
  assert.equal(f.daemon.sent.length, 0);
  f.advance(60_000);
  f.daemon.quota(80);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
});

test('quota is refreshed after the delay and new exhaustion or authentication failure cancels dispatch without pausing', async (t) => {
  for (const blocked of ['weekly', 'auth'] as const) {
    const f = await fixture(t);
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      requestId: 'quota',
      text: 'check before dispatch',
      trigger: { kind: 'quota', delay: { min: 1, max: 1 } },
    });
    f.daemon.quota(80);
    await f.engine.tick();
    f.advance(60_000);
    f.daemon.quota(80);
    await f.engine.tick(); // Positive quota, then the first idle observation.
    const calls = f.daemon.usageCalls;
    f.advance(5000);
    if (blocked === 'weekly')
      f.daemon.quota(0); // Another conversation consumed the quota.
    else
      f.daemon.reports = [
        { id: 'account-1', fetchedAt: f.now(), available: false, problem: 'auth', windows: [] },
      ];
    await f.engine.tick();
    assert.equal(f.daemon.usageCalls, calls + 1, 'Final check bypasses the minute cache');
    assert.equal(f.daemon.sent.length, 0);
    assert.equal(f.store.state.jobs[0].dueAt, null);
    assert.equal(
      f.store.state.jobs[0].wait,
      blocked === 'weekly' ? 'quota-exhausted' : 'quota-auth',
    );
    // Recovers automatically once valid quota returns.
    f.advance(60_000);
    f.daemon.quota(80);
    await f.engine.tick();
    f.advance(60_000);
    f.daemon.quota(80);
    await f.ready();
    assert.equal(f.daemon.sent.length, 1);
  }
});

test('failed usage reads back off for TTL while preserving reason and recover automatically', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 0, max: 0 } });
  let offline = true;
  const originalUsage = f.daemon.usage.bind(f.daemon);
  f.daemon.usage = async () => {
    if (offline) {
      f.daemon.usageCalls++;
      throw new Error('offline');
    }
    return originalUsage();
  };
  await f.ready();
  await f.ready();
  assert.equal(f.daemon.usageCalls, 1);
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].wait, 'quota-check-failed');
  assert.equal(f.engine.snapshot(f.id).jobs[0].quotaRetryAt, f.now() + 50_000);
  assert.equal(f.store.state.jobs[0].quotaRetryAt, undefined);
  offline = false;
  f.advance(60_000);
  f.daemon.quota(80);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.engine.snapshot(f.id).jobs[0].quotaRetryAt, undefined);
});

test('closed recovery after restart keeps the original account, delay and final quota guard', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 1, max: 1 } });
  f.daemon.quota(0);
  await f.engine.tick();
  const original = f.store.state.jobs[0];
  const next = await f.restart(() => 0);
  f.daemon.agent.status = 'closed';
  const bridge: Bridge = f.daemon;
  bridge.usage = async (id, reportId) => {
    assert.equal(id, f.id);
    assert.equal(reportId, 'account-1');
    return structuredClone(f.daemon.reports);
  };
  f.daemon.quota(90);
  await f.engine.tick();
  assert.equal(next.state.jobs[0].dueAt, f.now() + 60_000);
  f.advance(60_000);
  f.daemon.quota(90);
  await f.engine.tick();
  f.advance(5000);
  f.daemon.quota(0);
  await f.engine.tick();
  assert.equal(next.state.jobs[0].wait, 'quota-exhausted');
  assert.equal(f.daemon.sent.length, 0);
  f.advance(60_000);
  f.daemon.quota(90);
  await f.engine.tick();
  f.advance(60_000);
  f.daemon.quota(90);
  await f.ready();
  assert.deepEqual(f.daemon.sent, [{ id: original.messageId, text: original.text }]);
});

test('a live session cannot reuse a closed report after switching accounts', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 2, max: 2 } });
  f.daemon.quota(0);
  await f.engine.tick();
  f.advance(5000);
  f.daemon.agent.status = 'closed';
  f.daemon.quota(60);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].wait, 'time');
  f.advance(5000);
  f.daemon.agent.status = 'idle';
  f.daemon.quota(60, 'other-account');
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].wait, 'quota-account-changed');
  assert.equal(f.store.state.jobs[0].dueAt, null);
});

test('unbound closed sessions show the lookup problem and retry without guessing an account', async (t) => {
  const f = await fixture(t);
  f.daemon.agent.status = 'closed';
  await f.add({ kind: 'quota', delay: { min: 0, max: 0 } });
  const bridge: Bridge = f.daemon;
  bridge.usage = async (_, reportId) => {
    assert.equal(reportId, undefined);
    throw new QuotaLookupError('quota-session-unloaded');
  };
  await f.ready();
  const job = f.engine.snapshot(f.id).jobs[0];
  assert.equal(job.wait, 'quota-session-unloaded');
  assert.equal(job.quotaRetryAt, f.now() + 55_000);
  assert.equal(job.dueAt, null);
  assert.equal(f.daemon.sent.length, 0);
});

test('a quota failure holds existing user messages without changing their text or adding duplicate continue', async (t) => {
  const f = await fixture(t);
  const scheduled = f.now() + 600_000;
  await f.add({ kind: 'at', at: scheduled }, 'review the result');
  await f.policy({ automatic: true, quotaResume: true, delay: { min: 1, max: 1 } });
  await f.end('failed', 'usage limit reached');
  assert.equal(f.store.state.jobs.length, 1);
  assert.equal(f.store.state.jobs[0].quotaHold, true);
  f.daemon.quota(0);
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  f.advance(60_000);
  f.daemon.quota(80);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].dueAt, scheduled, 'Original later schedule remains effective');
  f.advance(600_000);
  f.daemon.quota(80);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.daemon.sent[0].text, 'review the result');
});

test('user quota schedule observes recovery and sends after delay without automatic continuation', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 1, max: 1 } });
  f.daemon.quota(0);
  await f.engine.tick();
  f.advance(60_000);
  f.daemon.quota(70);
  await f.engine.tick();
  const due = f.store.state.jobs[0].dueAt;
  assert.equal(due, f.now() + 60_000);
  f.advance(60_000);
  f.daemon.quota(70);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.store.state.jobs[0].dueAt, due);
});

test('authentication failure pauses continuation policy', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true });
  await f.end('failed', '401 unauthorized');
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.policies[f.id].paused, true);
  assert.equal(f.store.state.policies[f.id].notice, 'error-auth');
});

test('a positive report from before the latest quota failure cannot release queued messages', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.policy({ automatic: true, quotaResume: true });
  f.daemon.quota(80);
  f.advance(30_000);
  await f.end('failed', 'usage limit reached');
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].dueAt, null);
  assert.equal(f.store.state.jobs[0].wait, 'quota-unknown');
});

test('bounded transient retries deduplicate hooks and quota uses recovery path', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true, quotaResume: true, maxRetries: 2 });
  const turn = await f.end('failed');
  await f.end('failed', '503 overloaded', turn);
  assert.equal(f.store.state.jobs.length, 1);
  assert.equal(f.store.state.jobs[0].dueAt, f.now() + 33_000);
  f.advance(40_000);
  await f.ready();
  await f.end('failed', 'quota exhausted');
  assert.equal(f.store.state.jobs[1].trigger.kind, 'quota');
  f.daemon.quota(70);
  await f.engine.tick();
  f.advance(300_000);
  f.daemon.quota(70);
  await f.ready();
  await f.end('failed');
  assert.equal(f.store.state.policies[f.id].paused, true);
  assert.equal(f.store.state.jobs.filter((j) => j.status === 'queued').length, 0);
});

test('manual input, permission requests, provider changes and cancellation stop automatic continuation', async (t) => {
  for (const mutation of ['input', 'permission', 'provider', 'cancel'] as const) {
    const f = await fixture(t);
    await f.policy({ automatic: true, retry: true });
    await f.end('failed', '503 overloaded');
    f.advance(40_000);
    await f.engine.tick();
    if (mutation === 'input')
      f.daemon.agent.lastUserMessageAt = new Date(f.now() + 1).toISOString();
    if (mutation === 'permission')
      f.daemon.agent.pendingPermissions = [{ id: 'permission' }] as Agent['pendingPermissions'];
    if (mutation === 'provider') f.daemon.agent.model = 'other';
    if (mutation === 'cancel') await f.end('canceled');
    f.advance(3000);
    await f.engine.tick();
    assert.equal(f.daemon.sent.length, 0, mutation);
  }
});

test('activity in another session cannot interrupt an authorized deadline', async (t) => {
  const f = await fixture(t);
  await f.schedule('on time');
  f.advance(1000);
  let other: Promise<unknown> | undefined;
  f.daemon.beforeSend = () => {
    other = f.engine.pauseAgent('different-session', 'permission');
  };
  await f.engine.tick();
  await other;
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['on time'],
  );
});

test('a withdrawal queued behind a pending scheduler pass still cancels the send', async (t) => {
  const f = await fixture(t);
  await f.schedule('withdrawn');
  f.advance(1000);
  const job = f.store.state.jobs[0];
  const tick = f.engine.tick();
  await Promise.all([
    tick,
    f.engine.edit({ agentId: f.id, id: job.id, revision: job.revision, action: 'withdraw' }),
  ]);
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].status, 'canceled');
});

test('expiry processes every queued item locally even while a delivery receipt is unresolved', async (t) => {
  const f = await fixture(t);
  await f.schedule('ambiguous');
  await f.schedule('queued-1');
  await f.schedule('queued-2');
  await f.store.change((s) => {
    s.jobs[0].status = 'unknown';
  });
  f.daemon.snapshotError = true;
  f.advance(8 * 86_400_000);
  await f.engine.tick();
  const reopened = await f.restart();
  assert.deepEqual(
    reopened.state.jobs.map((j) => j.status),
    ['unknown', 'expired', 'expired'],
  );
  assert.equal(f.daemon.sent.length, 0);
});

test('withdrawing during writer setup keeps the queued revision usable until the RPC starts', async (t) => {
  const f = await fixture(t);
  await f.schedule('withdraw during preflight');
  const job = f.store.state.jobs[0];
  f.advance(1000);
  let withdrawal: Promise<unknown> | undefined;
  f.daemon.beforeSend = () => {
    withdrawal = f.engine.edit({
      agentId: f.id,
      id: job.id,
      revision: job.revision,
      action: 'withdraw',
    });
  };
  await f.engine.tick();
  await withdrawal;
  await f.ready();
  assert.equal(f.store.state.jobs[0].status, 'canceled');
  assert.equal(f.daemon.sent.length, 0);
});

test('a clock deadline expiring while opening the writer cannot be sent', async (t) => {
  const f = await fixture(t);
  await f.schedule('stale');
  f.advance(1000);
  f.daemon.beforeSend = () => {
    f.advance(f.store.state.jobs[0].expiresAt - f.now());
  };
  await f.engine.tick();
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].status, 'expired');
  assert.equal(f.daemon.sent.length, 0);
});

test('a healthy session cannot mask another session losing its host connection', async (t) => {
  const f = await fixture(t);
  const snapshot = f.daemon.snapshot.bind(f.daemon);
  let offline = false;
  f.daemon.snapshot = async (id = f.id) => {
    if (offline && id === 'offline') throw new Error('Disconnected');
    return { ...(await snapshot()), id };
  };
  await f.engine.add({
    allowDelivery: true,
    agentId: 'offline',
    requestId: randomUUID(),
    text: 'waiting',
    trigger: { kind: 'at', at: f.now() + 1000 },
  });
  await f.schedule('healthy');
  offline = true;
  f.advance(1000);
  await f.engine.tick();
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['healthy'],
  );
  assert.equal(f.engine.reconnecting, true);
  assert.equal(f.engine.error, null);
  offline = false;
  f.advance(2_000);
  await f.engine.tick();
  assert.equal(f.engine.reconnecting, false);
  assert.equal(f.engine.error, null);
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['healthy', 'waiting'],
  );
});

for (const action of ['save', 'add'] as const)
  test(`a model change before ${action} pauses continuation and resets user quota bindings`, async (t) => {
    const f = await fixture(t);
    await f.engine.add({
      allowDelivery: true,
      agentId: f.id,
      requestId: 'bound-quota',
      text: 'bound to original model',
      trigger: { kind: 'quota', delay: { min: 1, max: 1 } },
    });
    await f.store.change((s) => {
      s.jobs[0].quotaIds = ['old-account'];
      s.jobs[0].quotaWindowIds = ['old_window'];
    });
    f.daemon.agent.model = 'replacement-model';
    if (action === 'save') await f.policy({ automatic: true });
    if (action === 'add') await f.schedule('scheduled for replacement model');
    const original = f.store.state.jobs[0];
    assert.deepEqual(original.quotaIds, []);
    assert.deepEqual(original.quotaWindowIds, []);
    if (action === 'add') assert.equal(f.store.state.policies[f.id].paused, true);
  });

test('a model change during receipt confirmation pauses continuation without pausing user messages', async (t) => {
  const f = await fixture(t);
  await f.schedule('first');
  await f.schedule('second', f.now() + 60_000);
  f.advance(1000);
  f.daemon.onSnapshot = async () => {
    if (f.daemon.sent.length) f.daemon.agent.model = 'replacement-model';
  };
  await f.ready();
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['first'],
  );
  assert.equal(f.store.state.policies[f.id].paused, true);
  assert.equal(f.store.state.jobs[1].status, 'queued');
});

test('pre-send race and a queued edit invalidate delivery without an ambiguous resend', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.policy({ automatic: true });
  f.daemon.beforeSend = () => {
    f.daemon.agent.status = 'running';
  };
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].status, 'queued');
  f.daemon.agent.status = 'idle';
  f.daemon.beforeSend = () => f.engine.fence();
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
});

test('editing updates a queued message in place without pausing and preserves quota timing', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 2, max: 5 } }, 'original');
  await f.add({ kind: 'idle' }, 'second');
  await f.store.change((s) =>
    Object.assign(s.jobs[0], {
      dueAt: f.now() + 210_000,
      sampledDelayMs: 210_000,
      sawExhausted: true,
      quotaIds: ['account-1'],
    }),
  );
  const original = structuredClone(f.store.state.jobs[0]);
  const saved = await f.engine.revise({
    agentId: f.id,
    id: original.id,
    revision: original.revision,
    allowDelivery: true,
    action: 'edit',
    requestId: 'edit-1',
    text: 'revised',
    trigger: original.trigger,
  });
  assert.ok('ok' in saved);
  assert.equal(f.store.state.jobs[0].id, original.id);
  assert.equal(f.store.state.jobs[0].text, 'revised');
  assert.equal(f.store.state.jobs[0].sampledDelayMs, original.sampledDelayMs);
  assert.equal(f.store.state.jobs[0].dueAt, original.dueAt);
  assert.deepEqual(f.store.state.jobs[0].quotaIds, original.quotaIds);
  const reopened = await f.restart();
  f.advance(210_000);
  f.daemon.quota(80);
  await f.ready();
  assert.equal(reopened.state.jobs[0].status, 'sent');
  assert.equal(f.daemon.sent[0].text, 'revised');
});

test('an acknowledged edit or lost acknowledgement is idempotent and rejects conflicting payloads', async (t) => {
  const f = await fixture(t);
  await f.add();
  const j = f.store.state.jobs[0];
  const input = {
    agentId: f.id,
    id: j.id,
    revision: j.revision,
    allowDelivery: true,
    action: 'edit' as const,
    requestId: 'edit-once',
    text: 'one revised message',
    trigger: { kind: 'idle' as const },
  };
  await f.engine.revise(input);
  const rev = f.store.state.jobs[0].revision;
  await f.engine.revise(input);
  assert.equal(f.store.state.jobs[0].revision, rev);
  assert.equal(f.store.state.policies[f.id].automatic, false);
  assert.ok('rejected' in (await f.engine.revise({ ...input, text: 'different payload' })));
  const reopened = await f.restart();
  await f.engine.revise(input);
  assert.equal(reopened.state.jobs[0].revision, rev);
  await f.ready();
  assert.equal(f.daemon.sent[0].text, input.text);
  await f.engine.revise(input);
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(reopened.state.jobs[0].status, 'sent');
});

test('rescheduling updates expiry, rejects stale edits, and does not reset an unchanged elapsed time', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'at', at: f.now() + 60_000 });
  const j = f.store.state.jobs[0];
  const input = {
    agentId: f.id,
    id: j.id,
    revision: j.revision,
    allowDelivery: true,
    action: 'edit' as const,
    requestId: 'edit-time',
    text: 'changed',
    trigger: j.trigger,
  };
  assert.ok('rejected' in (await f.engine.revise({ ...input, revision: 99 })));
  f.advance(120_000);
  assert.ok('ok' in (await f.engine.revise(input)));
  const at = f.now() + 30 * 86_400_000;
  assert.ok(
    'ok' in
      (await f.engine.revise({
        ...input,
        requestId: 'edit-time-2',
        revision: f.store.state.jobs[0].revision,
        trigger: { kind: 'at', at },
      })),
  );
  assert.equal(f.store.state.jobs[0].dueAt, at);
  assert.ok(f.store.state.jobs[0].expiresAt > at);
});

test('withdrawing during an idle check fences delivery and retains the original in history', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.policy({ automatic: true });
  await f.engine.tick();
  f.advance(2500);
  let entered!: () => void, release!: () => void;
  const reached = new Promise<void>((r) => {
    entered = r;
  });
  const gate = new Promise<void>((r) => {
    release = r;
  });
  f.daemon.onSnapshot = async () => {
    entered();
    await gate;
  };
  const tick = f.engine.tick();
  await reached;
  const j = f.store.state.jobs[0];
  const withdrawal = f.engine.edit({
    agentId: f.id,
    id: j.id,
    revision: j.revision,
    action: 'withdraw',
  });
  release();
  await tick;
  await withdrawal;
  f.daemon.onSnapshot = null;
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.jobs[0].status, 'canceled');
  assert.equal(f.store.state.jobs[0].wait, 'withdrawn');
  assert.equal(f.store.state.jobs[0].text, 'hello');
});

test('only unsent messages can be withdrawn or edited, and identities stay scoped', async (t) => {
  const f = await fixture(t);
  await f.add();
  const j = f.store.state.jobs[0];
  await assert.rejects(
    f.engine.edit({ agentId: 'other', id: j.id, revision: 0, action: 'withdraw' }),
    /Queue changed/,
  );
  for (const status of ['dispatching', 'unknown', 'sent', 'canceled', 'expired'] as const) {
    await f.store.change((s) => {
      s.jobs[0].status = status;
    });
    for (const action of ['withdraw', 'edit'] as const)
      await assert.rejects(
        f.engine.edit({ agentId: f.id, id: j.id, revision: 0, action, text: 'late edit' }),
        /already being delivered/,
      );
  }
  assert.equal(f.daemon.sent.length, 0);
});

test('lost send acknowledgement is verified without resending and resumes without pausing', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.add();
  await f.policy({ automatic: true });
  f.daemon.sendError = true;
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.store.state.jobs[0].status, 'unknown');
  f.advance(5_000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].status, 'sent');
  assert.equal(f.store.state.policies[f.id].paused, false);
  assert.equal(f.daemon.sent.length, 1);
});

test('crash after persisting dispatch state recovers as unknown and does not resend', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.policy({ automatic: true });
  await f.store.change((s) => {
    s.jobs[0].status = 'dispatching';
    s.jobs[0].frozenText = s.jobs[0].text;
  });
  const next = await f.restart();
  assert.equal(next.state.jobs[0].status, 'unknown');
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
});

test('a clean reload preserves every queued task, its order, conditions and policy', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    text: 'scheduled',
    requestId: 'timed',
    trigger: { kind: 'at', at: f.now() + 60_000 },
  });
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    text: 'waiting for quota',
    requestId: 'quota',
    trigger: { kind: 'quota', delay: { min: 2, max: 5 } },
  });
  await f.engine.add({
    allowDelivery: true,
    agentId: f.id,
    text: 'waiting for later',
    requestId: 'later',
    trigger: { kind: 'at', at: f.now() + 300_000 },
  });
  await f.store.change((s) =>
    Object.assign(s.jobs[1], {
      quotaIds: ['subscription-a'],
      sawExhausted: true,
      quotaObservedAt: f.now(),
      sampledDelayMs: 210_000,
      dueAt: f.now() + 210_000,
    }),
  );
  const before = State.parse(f.store.state);
  const persisted = await readFile(join(f.directory, 'state.json'), 'utf8');
  const next = await f.restart();
  assert.deepEqual(next.state, before);
  assert.equal(
    await readFile(join(f.directory, 'state.json'), 'utf8'),
    persisted,
    'Reload does not rewrite a settled queue',
  );
  await f.ready();
  assert.equal(f.daemon.sent.length, 0, 'A reload does not accelerate scheduled work');
  f.advance(60_000);
  f.daemon.quota(80, 'subscription-a');
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.daemon.sent[0].text, 'scheduled');
  assert.equal(next.state.jobs[0].messageId, before.jobs[0].messageId);
  assert.equal(next.state.jobs[1].dueAt, before.jobs[1].dueAt);
  assert.equal(next.state.jobs[1].sampledDelayMs, before.jobs[1].sampledDelayMs);
  assert.equal(next.state.jobs[2].status, 'queued');
});

test('legacy 0.2.0 state.json containing removed evo-goal fields migrates cleanly on Store.open', async (t) => {
  const f = await fixture(t);
  await f.schedule('keep user scheduled message', f.now() + 60_000);
  await f.policy({ automatic: true, retry: true });
  const statePath = join(f.directory, 'state.json');
  const raw = JSON.parse(await readFile(statePath, 'utf8'));
  raw.policies[f.id].goal = {
    id: 'legacy-goal-1',
    objective: 'Old evo-goal entry',
    status: 'paused',
    turns: 2,
    maxTurns: 10,
    expiresAt: f.now() + 3_600_000,
    nonce: 'nonce-1',
    progress: 'Old progress',
    evidence: [],
    noProgress: 0,
    nativeGoalOff: true,
  };
  raw.jobs[0].goalId = null;
  raw.jobs.push({
    ...raw.jobs[0],
    id: randomUUID(),
    requestId: 'goal:nonce-1',
    source: 'goal',
    goalId: 'legacy-goal-1',
    text: 'continue\n\nObjective: Old evo-goal entry',
  });
  await f.engine.stop();
  await writeFile(statePath, JSON.stringify(raw));
  const reopened = new Store(f.directory);
  await reopened.open();
  try {
    assert.equal(reopened.state.jobs.length, 1);
    assert.equal(reopened.state.jobs[0]!.text, 'keep user scheduled message');
    assert.equal('goalId' in reopened.state.jobs[0]!, false);
    assert.equal('goal' in reopened.state.policies[f.id]!, false);
    assert.equal(reopened.state.policies[f.id]!.retry, true);
  } finally {
    await reopened.close();
  }
});

test('custom providers use retry continuation and repeated pre-send failures keep exact continueText', async (t) => {
  const f = await fixture(t);
  f.daemon.agent.provider = 'custom-provider';
  await f.policy({ automatic: true, retry: true, nativeGoalOff: false });
  await f.end('failed');
  f.advance(40_000);
  f.daemon.beforeSend = () => f.engine.fence();
  await f.ready();
  await f.ready();
  assert.equal(f.store.state.jobs.at(-1)?.text, 'continue');
  f.daemon.beforeSend = null;
  await f.ready();
  assert.equal(f.daemon.sent.at(-1)?.text, 'continue');
});

test('teardown fences a pending idle check before it can deliver', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.policy({ automatic: true });
  await f.engine.tick();
  f.advance(3000);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const blocked = new Promise<void>((r) => {
    release = r;
  });
  f.daemon.onSnapshot = async () => {
    enter();
    await blocked;
  };
  const tick = f.engine.tick();
  await entered;
  const stopped = f.engine.stop();
  release();
  await Promise.all([tick, stopped]);
  assert.equal(f.daemon.sent.length, 0);
});

test('storage refuses concurrent writers and corrupt data without overwriting it', async (t) => {
  const f = await fixture(t);
  await f.add();
  const other = new Store(f.directory);
  await assert.rejects(other.open());
  assert.equal((await stat(join(f.directory, 'state.json'))).mode & 0o777, 0o600);
  await f.engine.stop();
  await writeFile(join(f.directory, 'state.json'), '{broken');
  await assert.rejects(other.open());
  assert.equal(await readFile(join(f.directory, 'state.json'), 'utf8'), '{broken');
});

test('storage failure prevents sending, disconnect prevents sending, and teardown closes resources', async (t) => {
  const f = await fixture(t);
  await f.add();
  await f.policy({ automatic: true });
  f.daemon.snapshotError = true;
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  f.daemon.snapshotError = false;
  f.store.fault = 'lost lock';
  await assert.rejects(f.engine.tick());
  assert.equal(f.daemon.sent.length, 0);
  await f.engine.stop();
  assert.equal(f.daemon.closed, true);
});

test('closed session delivers on conversation quota recovery across persistence init and edit preserves quota window', async (t) => {
  const f = await fixture(t);
  f.daemon.agent.status = 'closed';
  f.daemon.agent.persistence = null;
  f.daemon.quota(40, 'codex:pro');
  const added = await f.engine.submit({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'closed-quota-1',
    text: 'resume closed session',
    trigger: { kind: 'quota', delay: { min: 2, max: 4 } },
  });
  assert.ok('id' in added);
  const { id } = added;
  await f.engine.tick();
  let job = f.engine.snapshot(f.id).jobs.find((item) => item.id === id)!;
  assert.equal(job.wait, 'time');
  assert.ok(job.dueAt !== null);

  // Editing while keeping quota mode preserves quotaWindowIds directly without pausing.
  await f.engine.edit({
    agentId: f.id,
    id,
    revision: job.revision,
    requestId: 'edit-closed-save',
    allowDelivery: true,
    action: 'edit',
    text: 'edited closed quota message',
    trigger: { kind: 'quota', delay: { min: 2, max: 4 } },
  });
  job = f.engine.snapshot(f.id).jobs.find((item) => item.id === id)!;
  assert.deepEqual(job.quotaWindowIds, ['weekly']);

  // Deliver to closed session (first turn transitions persistence null -> populated without session-changed pause)
  f.advance(6_000);
  f.daemon.quota(15, 'codex:pro');
  await f.engine.tick();
  job = f.engine.snapshot(f.id).jobs.find((item) => item.id === id)!;
  assert.equal(job.wait, 'time');

  f.advance(3 * 60_000);
  f.daemon.quota(15, 'codex:pro');
  f.daemon.afterSend = () => {
    f.daemon.agent.persistence = { provider: 'codex', sessionId: 'sess-closed-1', metadata: {} };
  };
  await f.engine.tick();
  job = f.engine.snapshot(f.id).jobs.find((item) => item.id === id)!;
  assert.equal(job.wait, 'idle-check');
  f.advance(5_000);
  f.daemon.quota(15, 'codex:pro');
  await f.engine.tick();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.daemon.sent[0].text, 'edited closed quota message');
  await f.engine.tick();
  const snapAfter = f.engine.snapshot(f.id);
  job = snapAfter.jobs.find((item) => item.id === id)!;
  assert.equal(job.status, 'sent');
  assert.equal(snapAfter.policies[f.id].paused, false);
});

test('cache respects job minFetchedAt within TTL and automatic quota continuation waits through auth errors without pausing', async (t) => {
  const f = await fixture(t);
  f.daemon.quota(0, 'codex:pro');
  const older = await f.engine.submit({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'older-check-1',
    text: 'older check',
    trigger: { kind: 'quota', delay: { min: 1, max: 1 } },
  });
  assert.ok('id' in older);
  await f.engine.tick();
  assert.equal(f.daemon.usageCalls, 1);

  // Withdraw older job so the newly created job becomes queue head, testing cached.at < minFetchedAt within 60s TTL
  const olderJob = f.engine.snapshot(f.id).jobs.find((j) => j.id === older.id)!;
  await f.engine.edit({
    agentId: f.id,
    id: olderJob.id,
    revision: olderJob.revision,
    requestId: 'withdraw-older-1',
    action: 'withdraw',
  });
  f.advance(6_000);
  f.daemon.quota(25, 'codex:pro');
  const newer = await f.engine.submit({
    allowDelivery: true,
    agentId: f.id,
    requestId: 'fresh-job-1',
    text: 'fresh job',
    trigger: { kind: 'quota', delay: { min: 1, max: 1 } },
  });
  assert.ok('id' in newer);
  await f.engine.tick();
  assert.equal(f.daemon.usageCalls, 2);
  assert.equal(f.engine.snapshot(f.id).jobs.find((j) => j.id === newer.id)?.wait, 'time');

  // Withdraw queued job so automatic quota continuation runs using the conversation's own subscription
  const newerJob = f.engine.snapshot(f.id).jobs.find((j) => j.id === newer.id)!;
  await f.engine.edit({
    agentId: f.id,
    id: newerJob.id,
    revision: newerJob.revision,
    requestId: 'withdraw-newer-1',
    action: 'withdraw',
  });
  await f.policy({
    automatic: true,
    quotaResume: true,
  });
  f.advance(6_000);
  f.daemon.quota(0, 'codex:pro');
  await f.end('failed', 'You hit your usage limit; rate limit exceeded.');
  const cont = f.engine.snapshot(f.id).jobs.find((j) => j.source === 'quota');
  assert.ok(cont);
  assert.deepEqual(cont.trigger, { kind: 'quota', delay: { min: 2, max: 5 } });

  f.advance(6_000);
  const originalUsage = f.daemon.usage.bind(f.daemon);
  let failAuth = true;
  f.daemon.usage = async () => {
    if (failAuth) throw new Error('Unauthorized: sign in again');
    return originalUsage();
  };
  await f.engine.tick();
  assert.equal(f.engine.snapshot(f.id).jobs.find((j) => j.id === cont.id)?.wait, 'quota-auth');
  assert.equal(f.daemon.sent.length, 0);
  // Once auth recovers after TTL, the continuation proceeds automatically.
  failAuth = false;
  f.advance(60_000);
  f.daemon.quota(25, 'codex:pro');
  await f.engine.tick();
  assert.equal(f.engine.snapshot(f.id).jobs.find((j) => j.id === cont.id)?.wait, 'time');
});

test('queued host deliveries do not falsely pause as session-changed or manual-input', async (t) => {
  const f = await fixture(t);
  f.daemon.agent.status = 'running';
  f.daemon.sendQueued = true;
  const due = f.now() + 60_000;
  const { id } = await f.schedule('queued while running', due);
  await f.schedule('also queued', due);
  f.advance(60_000);
  await f.engine.tick();
  await f.engine.tick();
  let job = f.engine.snapshot(f.id).jobs.find((j) => j.id === id)!;
  assert.equal(job.status, 'sent');
  assert.equal(job.wait, 'queued-on-host');
  f.daemon.latest = job.messageId;
  // When the running turn finishes and the host dequeues the queued message, observe() reconciles queued-on-host -> sent without pausing
  f.daemon.agent.lastUserMessageAt = new Date(f.now() + 5_000).toISOString();
  await f.end('completed');
  const snapAfter = f.engine.snapshot(f.id);
  job = snapAfter.jobs.find((j) => j.id === id)!;
  assert.equal(job.wait, 'sent');
  assert.equal(snapAfter.policies[f.id].paused, false);
});

test('a host queue receipt cannot claim concurrent manual input', async (t) => {
  const f = await fixture(t);
  f.daemon.sendQueued = true;
  f.daemon.afterSend = () => {
    f.daemon.latest = 'user-input';
    f.daemon.agent.lastUserMessageAt = new Date(f.now()).toISOString();
  };
  await f.schedule('due');
  f.advance(1000);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].wait, 'queued-on-host');
  assert.equal(f.store.state.policies[f.id].notice, 'manual-input');
});

test('saving edits cannot adopt manual input or a changed model and revive a scheduled retry', async (t) => {
  for (const reason of ['manual-input', 'session-changed'] as const) {
    const f = await fixture(t);
    await f.policy({ automatic: true, retry: true });
    await f.end('failed');
    if (reason === 'manual-input')
      f.daemon.agent.lastUserMessageAt = new Date(f.now()).toISOString();
    else f.daemon.agent.model = 'new-model';
    await assert.rejects(f.policy({ continueText: 'edited' }), /[Rr]efresh/);
    assert.equal(f.store.state.policies[f.id].notice, reason);
    assert.equal(f.store.state.policies[f.id].paused, true);
    assert.equal(f.store.state.jobs[0].status, 'canceled');
    f.advance(60_000);
    await f.ready();
    assert.equal(f.daemon.sent.length, 0);
  }
});

test('permission requests stop retries even if resolved before the next idle check', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true });
  await f.end('failed');
  f.daemon.agent.pendingPermissions = [{ id: 'wait' }] as Agent['pendingPermissions'];
  await f.engine.tick();
  f.daemon.agent.pendingPermissions = [];
  f.engine.wakeAgent(f.id);
  f.advance(60_000);
  await f.ready();
  assert.equal(f.store.state.policies[f.id].paused, true);
  assert.equal(f.store.state.jobs[0].status, 'canceled');
  assert.equal(f.daemon.sent.length, 0);
});

test('a failure skipped during pause or manual takeover cannot replay on resume', async (t) => {
  for (const manual of [true, false]) {
    const f = await fixture(t);
    await f.policy({ automatic: true, retry: true });
    if (manual) f.daemon.agent.lastUserMessageAt = new Date(f.now()).toISOString();
    else await f.engine.pauseAgent(f.id, 'session-closed');
    const turn = await f.end('failed');
    await f.policy({ paused: false });
    await f.end('failed', '503 overloaded', turn);
    assert.equal(f.store.state.jobs.length, 0);
    await f.end('failed');
    assert.equal(f.store.state.jobs.length, 1);
  }
});

test('success supersedes outstanding automatic retries and clears stale pending notices', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true });
  await f.end('failed');
  await f.end('failed');
  assert.equal(f.store.state.policies[f.id].notice, 'queue-already-pending');
  await f.end('completed');
  f.advance(60_000);
  await f.ready();
  assert.equal(f.daemon.sent.length, 0);
  assert.equal(f.store.state.policies[f.id].notice, '');
  assert.equal(f.store.state.policies[f.id].retryCount, 0);
});

test('disabling quota recovery restores the original deadline and keeps explicit quota checks', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, quotaResume: true, retry: true });
  const at = f.now() + 60_000;
  await f.schedule('deadline', at);
  await f.add({ kind: 'quota', delay: { min: 0, max: 0 } }, 'quota');
  await f.end('failed', 'quota exhausted');
  await f.policy({ quotaResume: false });
  assert.equal(f.store.state.jobs[0].dueAt, at);
  assert.equal(f.store.state.jobs[0].quotaHold, false);
  f.advance(60_000);
  f.daemon.quota(0);
  await f.ready();
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['deadline'],
  );
  assert.equal(f.store.state.jobs[1].wait, 'quota-exhausted');
});

test('a deliberate change of schedule clears an automatic hold, a text edit does not', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, quotaResume: true });
  await f.add();
  await f.end('failed', 'quota exhausted');
  for (const trigger of [{ kind: 'idle' }, { kind: 'at', at: f.now() + 1000 }] as const) {
    const job = f.store.state.jobs[0];
    await f.engine.edit({
      agentId: f.id,
      id: job.id,
      revision: job.revision,
      trigger,
      text: 'edited',
      action: 'edit',
      allowDelivery: true,
    });
    assert.equal(f.store.state.jobs[0].quotaHold, trigger.kind === 'idle');
  }
  f.advance(1000);
  await f.engine.tick();
  assert.equal(f.daemon.sent[0]?.text, 'edited');
});

test('a quota schedule still records exhaustion without replacing an existing pause reason', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, quotaResume: true });
  await f.add({ kind: 'quota', delay: { min: 0, max: 0 } });
  await f.engine.pauseAgent(f.id, 'session-closed');
  await f.end('failed', 'unrecognized');
  await f.end('failed', 'quota exhausted');
  assert.equal(f.store.state.policies[f.id].notice, 'session-closed');
  assert.equal(f.store.state.jobs[0].sawExhausted, true);
});

test('a rejected send or an interrupted dispatch stays receipt-only through reload and multiple idle passes', async (t) => {
  for (const interrupted of [true, false]) {
    const f = await fixture(t);
    await f.schedule('first');
    await f.schedule('next');
    f.advance(1000);
    if (interrupted) {
      await f.store.change((s) => {
        s.jobs[0].status = 'dispatching';
        s.jobs[0].frozenText = 'first';
      });
    } else {
      f.daemon.send = async () => {
        throw new SendRejected('denied');
      };
      await f.engine.tick();
    }
    let calls = 0;
    f.daemon.send = async () => {
      calls++;
    };
    const next = await f.restart();
    for (let i = 0; i < 4; i++) {
      f.advance(61_000);
      await f.ready();
    }
    assert.equal(calls, 0);
    assert.equal(next.state.jobs[0].status, 'unknown');
    assert.equal(next.state.jobs[1].status, 'queued');
    f.daemon.hasMessage = async () => true;
    f.advance(61_000);
    await f.engine.tick();
    assert.equal(next.state.jobs[0].status, 'sent');
  }
});

test('a revoked automatic send cannot be requeued after off and on while its receipt is missing', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true });
  await f.end('failed');
  let calls = 0;
  f.daemon.send = async () => {
    calls++;
    throw new Error('socket closed');
  };
  f.advance(60_000);
  await f.ready();
  assert.equal(f.store.state.jobs[0].status, 'unknown');
  await f.policy({ automatic: false });
  await f.policy({ automatic: true, retry: true });
  for (let i = 0; i < 4; i++) await f.ready();
  assert.equal(calls, 1);
  assert.equal(f.store.state.jobs[0].status, 'unknown');
});

test('disconnect retries use the original ID and stay bounded across plugin reloads', async (t) => {
  const f = await fixture(t);
  await f.schedule('deadline');
  const attempts: string[] = [];
  f.daemon.send = async (_agent, _text, id) => {
    attempts.push(id);
    throw new Error('socket closed');
  };
  for (let i = 0; i < 7; i++) {
    f.advance(65_000);
    await f.ready();
    await f.restart();
  }
  assert.equal(attempts.length, 4);
  assert.equal(new Set(attempts).size, 1);
});

test('an expired deadline is rejected if checking the session took too long', async (t) => {
  const f = await fixture(t);
  f.daemon.onSnapshot = async () => {
    f.advance(2000);
  };
  await assert.rejects(f.schedule('too late'), /future time/);
  assert.equal(f.store.state.jobs.length, 0);
});

test('a canceled turn revokes auto-retry even when a fresh host snapshot is unavailable', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true });
  await f.end('failed');
  f.daemon.snapshotError = true;
  await f.end('canceled');
  assert.equal(f.store.state.policies[f.id].notice, 'turn-canceled');
  assert.equal(f.store.state.jobs[0].status, 'canceled');
});

test('first-turn session initialization for the same observed prompt retains automatic continuation', async (t) => {
  const f = await fixture(t);
  f.daemon.agent.lastUserMessageAt = new Date(f.now()).toISOString();
  await f.policy({ automatic: true, retry: true });
  f.daemon.agent.persistence = { provider: 'codex', sessionId: 'first-session', metadata: {} };
  await f.end('failed');
  assert.equal(f.store.state.policies[f.id].paused, false);
  assert.equal(f.store.state.jobs[0].source, 'retry');
  f.daemon.agent.persistence = { provider: 'codex', sessionId: 'different-session', metadata: {} };
  await f.engine.tick();
  assert.equal(f.store.state.policies[f.id].paused, true);
  assert.equal(f.store.state.jobs[0].status, 'canceled');
});

test('a delayed host timeline after acceptance does not count our own message as a takeover', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true });
  await f.add();
  f.daemon.afterSend = () => {
    f.daemon.latest = '';
    f.daemon.agent.lastUserMessageAt = null;
  };
  await f.ready();
  await f.engine.tick();
  f.daemon.latest = f.daemon.sent[0].id;
  f.daemon.agent.lastUserMessageAt = new Date(f.now()).toISOString();
  await f.end('failed');
  assert.equal(f.store.state.policies[f.id].paused, false);
  assert.equal(f.store.state.jobs[0].wait, 'sent');
  assert.equal(f.store.state.jobs[1].source, 'retry');
});

test('an unapproved legacy job cannot block an independently authorized quota message', async (t) => {
  const f = await fixture(t);
  await f.engine.add({
    requestId: 'legacy',
    text: 'legacy',
    agentId: f.id,
    trigger: { kind: 'idle' },
  });
  await f.add({ kind: 'quota', delay: { min: 0, max: 0 } }, 'quota');
  f.daemon.quota(80);
  await f.ready();
  assert.deepEqual(
    f.daemon.sent.map((m) => m.text),
    ['quota'],
  );
  assert.equal(f.store.state.jobs[0].status, 'queued');
});

test('a new quota failure invalidates a cached positive report from the same millisecond', async (t) => {
  const f = await fixture(t);
  await f.add({ kind: 'quota', delay: { min: 1, max: 1 } });
  f.daemon.quota(70);
  await f.engine.tick();
  await f.end('failed', 'quota exhausted');
  f.advance(5000);
  f.daemon.quota(0);
  await f.engine.tick();
  assert.equal(f.store.state.jobs[0].dueAt, null);
  assert.equal(f.daemon.usageCalls, 2);
});

test('lowering the attempt limit cancels an already scheduled attempt beyond the new limit', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true, maxRetries: 3 });
  await f.end('failed');
  f.advance(60_000);
  await f.ready();
  await f.end('failed');
  assert.equal(f.store.state.policies[f.id].retryCount, 2);
  await f.policy({ maxRetries: 1 });
  f.advance(120_000);
  await f.ready();
  assert.equal(f.daemon.sent.length, 1);
  assert.equal(f.store.state.jobs[1].status, 'canceled');
  assert.equal(f.store.state.policies[f.id].notice, 'retry-budget');
});

test('turning off quota recovery cancels a transient retry that is now waiting on quota', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true, quotaResume: true, delay: { min: 0, max: 0 } });
  await f.end('failed');
  await f.end('failed', 'quota exhausted');
  assert.equal(f.store.state.jobs[0].quotaHold, true);
  await f.policy({ quotaResume: false });
  f.advance(60_000);
  f.daemon.quota(100);
  await f.ready();
  assert.equal(f.store.state.jobs[0].status, 'canceled');
  assert.equal(f.daemon.sent.length, 0);
});

test('a failed turn superseded by a newer active turn cannot enqueue a continuation', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true });
  f.daemon.agent.activeTurn = { turnId: 'current', startedAt: null };
  await f.end('failed', '503 overloaded', 'old');
  f.daemon.agent.activeTurn = null;
  await f.end('failed', '503 overloaded', 'old');
  assert.equal(f.store.state.jobs.length, 0);
});

test('host-queued text awaiting its turn suppresses duplicate continuation', async (t) => {
  const f = await fixture(t);
  await f.policy({ automatic: true, retry: true });
  f.daemon.sendQueued = true;
  await f.schedule('already queued');
  f.advance(1000);
  await f.engine.tick();
  await f.end('failed');
  assert.equal(f.store.state.jobs.length, 1);
  f.daemon.latest = f.daemon.sent[0].id;
  f.daemon.agent.lastUserMessageAt = new Date(f.now() + 1).toISOString();
  await f.end('failed');
  assert.equal(f.store.state.jobs[1].source, 'retry');
});

test('a reconnect retry never reuses a possibly accepted message ID for an edited payload', async (t) => {
  const f = await fixture(t);
  await f.schedule('original');
  f.daemon.send = async () => {
    throw new Error('socket closed');
  };
  f.advance(1000);
  await f.ready();
  const j = f.store.state.jobs[0];
  assert.equal(j.status, 'queued');
  const input = { id: j.id, agentId: f.id, revision: j.revision };
  await assert.rejects(
    f.engine.edit({ ...input, action: 'edit', text: 'altered', allowDelivery: true }),
    /unconfirmed/,
  );
  await f.engine.edit({ ...input, action: 'cancel' });
  assert.equal(f.store.state.jobs[0].status, 'canceled');
});
