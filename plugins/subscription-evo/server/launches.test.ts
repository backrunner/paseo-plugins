import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Launch } from '../shared/model';
import { LaunchNotStarted, LaunchQueue, type LaunchBridge } from './launches';
import { Store } from './store';
import type { Notifier } from './usage';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'evo-launch-'));
  let now = 1000;
  let outcome: 'normal' | 'lost' | 'workspace' | 'permission' = 'normal';
  let visible = true;
  const starts: Launch[] = [];
  const notifications: Parameters<Notifier['notify']>[0][] = [];
  const workspace = { name: 'Development', directory: '/workspace' };
  let projects: Record<
    string,
    { name: string; rootPath: string; kind: 'git' | 'non_git' | 'directory' }
  > = {
    'proj-git': { name: 'Paseo Plugins', rootPath: '/repo/paseo-plugins', kind: 'git' },
    'proj-dir': { name: 'Notes', rootPath: '/tmp/notes', kind: 'directory' },
  };
  const bridge: LaunchBridge = {
    serverId: 'test-host',
    async launchWorkspace(id) {
      return id === 'target' ? workspace : null;
    },
    async launchProject(id) {
      return projects[id] ?? null;
    },
    async createScheduledAgent(launch, allowed) {
      assert.ok(allowed());
      if (outcome === 'workspace') throw new LaunchNotStarted('workspace');
      if (outcome === 'permission') throw new LaunchNotStarted('permission');
      starts.push(launch);
      if (outcome === 'lost') throw new Error('Reply lost after creation');
    },
    async confirmScheduledAgent(launch) {
      return visible && starts.some((record) => record.id === launch.id);
    },
  };
  const notifier: Notifier = {
    notify(input) {
      notifications.push(input);
    },
  };
  // An existing 0.1.8 installation has no launch records in its state document.
  await writeFile(
    join(directory, 'state.json'),
    JSON.stringify({ version: 1, revision: 4, jobs: [], policies: {}, events: [] }),
  );
  let store = new Store(directory);
  await store.open();
  let queue = new LaunchQueue(store, bridge, () => now, notifier);
  t.after(async () => {
    await queue.stop();
    await store.close();
    await rm(directory, { force: true, recursive: true });
  });
  const input = {
    requestId: 'launch-receipt',
    workspaceId: 'target',
    directory: '/workspace',
    text: 'First message',
    at: 10_000,
    config: {
      provider: 'codex',
      model: 'model',
      mode: 'mode',
      thinking: 'high',
      options: { flag: true },
    },
  };
  return {
    bridge,
    get queue() {
      return queue;
    },
    get store() {
      return store;
    },
    input,
    starts,
    notifications,
    advance: (to: number) => {
      now = to;
    },
    loseReply: () => {
      outcome = 'lost';
    },
    denyCreation: () => {
      outcome = 'permission';
    },
    removeWorkspace: () => {
      outcome = 'workspace';
    },
    restoreWorkspace: () => {
      outcome = 'normal';
    },
    setVisible: (value: boolean) => {
      visible = value;
    },
    async restart() {
      await queue.stop();
      await store.close();
      store = new Store(directory);
      await store.open();
      queue = new LaunchQueue(store, bridge, () => now, notifier);
    },
  };
}

test('a one-time schedule persists its draft and starts once after the deadline across reload', async (t) => {
  const f = await fixture(t);
  const [first, duplicate] = await Promise.all([f.queue.submit(f.input), f.queue.submit(f.input)]);
  assert.deepEqual(duplicate, first);
  await assert.rejects(f.queue.submit({ ...f.input, text: 'different' }), /already used/);
  assert.equal(f.store.state.launches.length, 1);
  const saved = f.store.state.launches[0]!;
  f.advance(9999);
  await f.queue.tick();
  assert.equal(f.starts.length, 0);
  await f.restart();
  f.advance(10_000);
  await Promise.all([f.queue.tick(), f.queue.tick()]);
  await f.queue.tick();
  assert.deepEqual(
    f.starts.map(({ config, text, agentId }) => ({ config, text, agentId })),
    [{ config: f.input.config, text: f.input.text, agentId: saved.agentId }],
  );
  assert.equal(f.store.state.launches[0]?.status, 'started');
});

test('edited and withdrawn launches update directly without pausing and reject stale revisions', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  const { id } = f.store.state.launches[0]!;
  await assert.rejects(
    f.queue.edit({
      id,
      action: 'update',
      revision: 0,
      details: { text: 'Past time', at: 500 },
    }),
    /future/,
  );
  const { launch } = await f.queue.edit({
    id,
    action: 'update',
    revision: 0,
    details: { text: 'Revised', at: 20_000 },
  });
  assert.equal(launch.status, 'scheduled');
  await assert.rejects(f.queue.edit({ id, action: 'cancel', revision: 0 }), /changed/);
  assert.deepEqual(await f.queue.submit(f.input), { id }, 'late receipt cannot undo the edit');
  f.advance(f.input.at);
  await f.queue.tick();
  assert.equal(f.starts.length, 0);
  await f.queue.edit({ id, action: 'cancel', revision: launch.revision });
  f.advance(21_000);
  await f.queue.tick();
  assert.equal(f.starts.length, 0);
  assert.equal(f.store.state.launches[0]?.text, 'Revised');
});

test('a legacy paused launch survives reload and requires a deliberate reschedule', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  await f.store.change(({ launches }) => {
    launches[0].status = 'paused';
  });
  await f.restart();
  f.advance(f.input.at);
  await f.queue.tick();
  const [held] = f.store.state.launches;
  assert.equal(held.status, 'paused');
  assert.equal(f.starts.length, 0);
  const at = f.input.at + 10_000;
  await f.queue.edit({
    id: held.id,
    revision: held.revision,
    action: 'update',
    details: { text: 'Rescheduled', at },
  });
  f.advance(at);
  await f.queue.tick();
  assert.deepEqual(
    f.starts.map((launch) => launch.text),
    ['Rescheduled'],
  );
});

test('an unconfirmed start is automatically verified after restart without another start', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  f.loseReply();
  f.advance(f.input.at);
  await f.queue.tick();
  assert.equal(f.store.state.launches[0]?.status, 'unknown');
  await f.restart();
  const { id, revision } = f.store.state.launches[0]!;
  await assert.rejects(f.queue.edit({ id, revision, action: 'cancel' }), /no longer/);
  // Automatically confirms started on the next tick without manual check click.
  await f.queue.tick();
  assert.equal(f.store.state.launches[0]?.status, 'started');
  assert.equal(f.store.state.launches[0]?.problem, null);
  assert.equal(f.starts.length, 1);
});

test('rejects an unavailable target and keeps retrying after backoff when a workspace disappears', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.queue.submit({ ...f.input, directory: '/other' }), {
    rejected: 'The selected workspace changed or is unavailable',
  });
  await f.queue.submit(f.input);
  f.removeWorkspace();
  f.advance(f.input.at);
  await f.queue.tick();
  assert.equal(f.store.state.launches[0]?.status, 'scheduled');
  assert.equal(f.store.state.launches[0]?.problem, 'workspace');
  assert.equal(f.starts.length, 0);
  const problemNotifications = f.notifications.length;
  // Backoff prevents immediate re-attempt before 30s.
  f.advance(f.input.at + 10_000);
  await f.queue.tick();
  assert.equal(f.notifications.length, problemNotifications);
  // Once workspace recovers and backoff elapses, it starts automatically without manual resume.
  f.restoreWorkspace();
  f.advance(f.input.at + 30_000);
  await f.queue.tick();
  assert.equal(f.store.state.launches[0]?.status, 'started');
  assert.equal(f.store.state.launches[0]?.problem, null);
  assert.equal(f.starts.length, 1);
});

test('reload converts an interrupted start to unknown, auto-retries when undelivered, and notifies on start', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  await f.store.change((state) => {
    state.launches[0]!.status = 'starting';
  });
  await f.restart();
  assert.equal(f.store.state.launches[0]?.status, 'unknown');
  f.advance(f.input.at);
  // First tick confirms it was not started and requeues it with the same idempotency ID.
  await f.queue.tick();
  assert.equal(f.store.state.launches[0]?.status, 'scheduled');
  assert.equal(f.store.state.launches[0]?.problem, 'connection');
  assert.equal(f.starts.length, 0);
  // After backoff (or reconnect wake), it starts automatically and notifies.
  f.queue.onReconnected();
  await f.queue.tick();
  assert.equal(f.store.state.launches[0]?.status, 'started');
  assert.equal(f.store.state.launches[0]?.problem, null);
  assert.equal(f.starts.length, 1);
  assert.equal(f.notifications.at(-1)?.open?.type, 'agent');
});

test('unconfirmed starts retain the recovery limit across reloads and still reconcile later', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  f.loseReply();
  f.setVisible(false);
  for (let i = 0; i < 7; i++) {
    f.advance(f.input.at + i * 70_000);
    await f.queue.tick();
    f.advance(f.input.at + i * 70_000 + 6000);
    await f.queue.tick();
    await f.restart();
  }
  assert.equal(f.starts.length, 4);
  assert.equal(new Set(f.starts.map((s) => s.agentId)).size, 1);
  assert.equal(f.store.state.launches[0].status, 'unknown');
  f.setVisible(true);
  await f.queue.tick();
  assert.equal(f.store.state.launches[0].status, 'started');
});

test('a denied creation is actionable and does not consume connection retries', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  f.denyCreation();
  f.advance(f.input.at);
  await f.queue.tick();
  await f.restart();
  f.advance(f.input.at + 120_000);
  await f.queue.tick();
  const launch = f.store.state.launches[0];
  assert.equal(launch.problem, 'permission');
  assert.equal(launch.status, 'paused');
  assert.equal(launch.recoveryAttempts, undefined);
  assert.equal(f.notifications.length, 1);
  assert.equal(f.starts.length, 0);
  await f.queue.edit({ id: launch.id, revision: launch.revision, action: 'cancel' });
  assert.equal(f.store.state.launches[0].status, 'canceled');
});

test('a manual retry reconciles first, preserves the original request and grants one attempt', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  const original = f.store.state.launches[0];
  await f.store.change(({ launches }) => {
    Object.assign(launches[0], {
      status: 'unknown',
      problem: 'unconfirmed',
      recoveryAttempts: 3,
      revision: 11,
    });
  });
  f.advance(f.input.at + 60_000);
  await f.restart();
  await f.queue.tick();
  assert.equal(f.starts.length, 0);
  const retry = { id: original.id, revision: 11, action: 'retry' as const };
  const results = await Promise.allSettled([f.queue.edit(retry), f.queue.edit(retry)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  f.loseReply();
  f.setVisible(false);
  await f.queue.tick();
  await f.restart();
  await f.queue.tick();
  f.advance(f.input.at + 180_000);
  await f.queue.tick();
  assert.equal(f.starts.length, 1);
  assert.deepEqual(f.starts[0], {
    ...original,
    status: 'starting',
    revision: 13,
    recoveryAttempts: 3,
  });
  assert.equal(f.store.state.launches[0].status, 'unknown');
  f.setVisible(true);
  const result = await f.queue.edit({ ...retry, revision: f.store.state.launches[0].revision });
  assert.equal(result.launch.status, 'started');
  await f.queue.tick();
  assert.equal(f.starts.length, 1);
});

test('a launch with a lost receipt allows stopping retries but never changes the original prompt', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  f.loseReply();
  f.setVisible(false);
  f.advance(f.input.at);
  await f.queue.tick();
  f.advance(f.input.at + 6000);
  await f.queue.tick();
  const { id, revision } = f.store.state.launches[0];
  await assert.rejects(
    f.queue.edit({
      id,
      revision,
      action: 'update',
      details: { text: 'altered', at: f.input.at + 60000 },
    }),
    /unconfirmed/,
  );
  await f.queue.edit({ id, revision, action: 'cancel' });
  f.advance(f.input.at + 70_000);
  await f.queue.tick();
  assert.equal(f.starts.length, 1);
});

test('schedules a new workspace launch with deterministic workspaceId, validates git worktrees, and runs once across reload', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(
    await f.queue.submit({
      requestId: 'nw-bad-project',
      text: 'Start in missing project',
      at: 10_000,
      config: f.input.config,
      newWorkspace: {
        projectId: 'missing',
        projectName: 'Missing',
        rootPath: '/missing',
        isolation: 'local',
        baseRef: null,
        branch: null,
        metadata: {},
      },
    }),
    { rejected: 'The selected project changed or is unavailable' },
  );
  assert.deepEqual(
    await f.queue.submit({
      requestId: 'nw-non-git-worktree',
      text: 'Worktree on non-git',
      at: 10_000,
      config: f.input.config,
      newWorkspace: {
        projectId: 'proj-dir',
        projectName: 'Notes',
        rootPath: '/tmp/notes',
        isolation: 'worktree',
        baseRef: null,
        branch: 'feat/test',
        metadata: {},
      },
    }),
    { rejected: 'Worktree isolation requires a Git project' },
  );
  const newWsInput = {
    requestId: 'nw-ok',
    text: 'Build scheduled feature',
    at: 15_000,
    config: f.input.config,
    newWorkspace: {
      projectId: 'proj-git',
      projectName: 'Paseo Plugins',
      rootPath: '/repo/paseo-plugins',
      isolation: 'worktree' as const,
      baseRef: { type: 'branch' as const, name: 'refs/remotes/origin/main' },
      branch: 'feat/scheduled',
      metadata: { 'issues.id': 'ENG-42' },
    },
  };
  const [first, dup] = await Promise.all([f.queue.submit(newWsInput), f.queue.submit(newWsInput)]);
  assert.deepEqual(dup, first);
  const saved = f.store.state.launches[0]!;
  assert.match(saved.workspaceId, /^wks_[a-f0-9]{16}$/);
  assert.equal(saved.workspaceName, 'Paseo Plugins');
  assert.equal(saved.directory, '/repo/paseo-plugins');
  assert.equal(saved.newWorkspace?.branch, 'feat/scheduled');
  await f.restart();
  f.advance(15_000);
  await f.queue.tick();
  assert.equal(f.starts.length, 1);
  assert.equal(f.starts[0]!.workspaceId, saved.workspaceId);
  assert.equal(f.starts[0]!.newWorkspace?.isolation, 'worktree');
  assert.equal(f.store.state.launches[0]!.status, 'started');
  assert.equal(f.store.state.launches[0]!.startedAt, 15_000);
});

test('deleting history cannot re-arm a withdrawn or rescheduled request on a delayed retry', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  const [first] = f.store.state.launches;
  const { launch } = await f.queue.edit({ id: first!.id, revision: 0, action: 'cancel' });
  assert.equal(launch.canceledAt, 1000);
  await f.queue.edit({ id: launch.id, revision: launch.revision, action: 'delete' });
  await f.restart();
  assert.ok('rejected' in (await f.queue.submit(f.input)));

  const other = { ...f.input, requestId: 'moved-earlier' };
  await f.queue.submit(other);
  const id = f.store.state.launches[0]!.id;
  await f.queue.edit({ id, revision: 0, action: 'update', details: { text: 'Edited', at: 2000 } });
  f.advance(2000);
  await f.queue.tick();
  await f.queue.manageHistory({
    targets: [{ id, revision: f.store.state.launches[0]!.revision }],
    action: 'delete',
  });
  await f.restart();
  assert.equal(f.store.state.launches.length, 0);
  assert.ok('rejected' in (await f.queue.submit(other)));
  assert.doesNotMatch(JSON.stringify(f.store.state), /First message|Edited|moved-earlier/);
  f.advance(f.input.at);
  await f.queue.tick();
  assert.equal(f.starts.length, 1);
  await f.queue.submit({ ...other, requestId: 'new-request', at: 20_000 });
  assert.deepEqual(f.store.state.retiredLaunchRequests, {}, 'expired protections are pruned');
});

test('full history checks beyond the first page and evicts only a finished archived record', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  f.advance(f.input.at);
  await f.queue.tick();
  await f.store.change(({ launches }) => {
    for (let i = 1; i < 500; i++) {
      launches.push({
        ...launches[0]!,
        id: randomUUID(),
        agentId: randomUUID(),
        requestId: `full-${i}`,
        ...(i === 1 ? { status: 'scheduled' as const, at: 20_000, archivedAt: 5000 } : {}),
      });
    }
  });
  const oldest = f.store.state.launches[0]!;
  const newLaunch = { ...f.input, requestId: 'fresh', at: 90_000 };
  f.queue.markAgentArchived(oldest.agentId);
  f.advance(80_000);
  assert.ok(
    'rejected' in (await f.queue.submit(newLaunch)),
    'expired archive state cannot cause eviction',
  );
  const checked = new Set<string>();
  f.bridge.conversationArchivedState = async (items) => {
    assert.ok(items.length <= 50);
    for (const item of items) checked.add(item.agentId);
    return new Map(
      items.filter((item) => item.agentId === oldest.agentId).map((item) => [item.agentId, true]),
    );
  };
  for (let i = 0; i < 10; i++) {
    f.advance(80_000 + i);
    await f.queue.listSummaries();
  }
  assert.equal(checked.size, 499);
  assert.ok('id' in (await f.queue.submit(newLaunch)));
  assert.equal(f.store.state.launches.length, 500);
  assert.equal(f.store.state.launches[0]?.requestId, 'full-1');
  assert.equal(f.store.state.launches.at(-1)?.requestId, 'fresh');
});

test('a late archive lookup cannot override newer host events or return deleted history', async (t) => {
  const f = await fixture(t);
  await f.queue.submit(f.input);
  await f.queue.submit({ ...f.input, requestId: 'second' });
  f.advance(f.input.at);
  await f.queue.tick();
  await f.queue.tick();
  const [first, second] = f.store.state.launches;
  let finish!: (result: ReadonlyMap<string, boolean>) => void;
  const pending = new Promise<ReadonlyMap<string, boolean>>((resolve) => {
    finish = resolve;
  });
  let reads = 0;
  f.bridge.conversationArchivedState = () => {
    reads++;
    return pending;
  };
  const a = f.queue.listSummaries();
  const b = f.queue.listSummaries();
  f.queue.markAgentArchived(first!.agentId);
  await f.queue.edit({ id: second!.id, revision: second!.revision, action: 'delete' });
  finish(
    new Map([
      [first!.agentId, false],
      [second!.agentId, false],
    ]),
  );
  for (const result of await Promise.all([a, b])) {
    assert.equal(result.length, 1);
    assert.equal(result[0]?.sessionArchived, true);
  }
  assert.equal(reads, 1);
  f.advance(f.input.at + 61_000);
  f.bridge.conversationArchivedState = async () => new Map();
  assert.equal((await f.queue.listSummaries())[0]?.sessionArchived, undefined);
});

test('launch history supports archive, unarchive, delete, batch cleanup, and Paseo session archive reflection', async (t) => {
  const f = await fixture(t);
  const archivedSessions = new Map<string, boolean>();
  let sessionChecks = 0;
  f.bridge.conversationArchivedState = async (items) => {
    sessionChecks++;
    const out = new Map<string, boolean>();
    for (const item of items) {
      out.set(item.agentId, archivedSessions.get(item.agentId) === true);
    }
    return out;
  };

  await f.queue.submit({ ...f.input, requestId: 'hist-1', at: 5_000, text: 'Started one' });
  await f.queue.submit({ ...f.input, requestId: 'hist-2', at: 6_000, text: 'Started two' });
  await f.queue.submit({
    ...f.input,
    requestId: 'hist-pending',
    at: 50_000,
    text: 'Still pending',
  });

  const pendingLaunch = f.store.state.launches.find((l) => l.requestId === 'hist-pending')!;
  await assert.rejects(
    f.queue.edit({ id: pendingLaunch.id, revision: pendingLaunch.revision, action: 'archive' }),
    /Only completed or withdrawn/,
  );
  await assert.rejects(
    f.queue.edit({ id: pendingLaunch.id, revision: pendingLaunch.revision, action: 'delete' }),
    /Only completed or withdrawn/,
  );

  f.advance(6_500);
  await f.queue.tick();
  await f.queue.tick();

  const first = f.store.state.launches.find((l) => l.requestId === 'hist-1')!;
  const second = f.store.state.launches.find((l) => l.requestId === 'hist-2')!;
  assert.equal(first.status, 'started');
  assert.equal(second.status, 'started');

  archivedSessions.set(first.agentId, true);
  let summaries = await f.queue.listSummaries();
  assert.equal(summaries.find((s) => s.id === first.id)?.sessionArchived, true);
  assert.equal(summaries.find((s) => s.id === second.id)?.sessionArchived, undefined);
  assert.equal(sessionChecks, 1);

  // Cached within TTL without redundant daemon queries; real-time hooks update immediately.
  summaries = await f.queue.listSummaries();
  assert.equal(sessionChecks, 1);
  f.queue.markWorkspaceArchived(second.workspaceId);
  summaries = await f.queue.listSummaries();
  assert.equal(summaries.find((s) => s.id === second.id)?.sessionArchived, true);
  f.queue.markAgentActive(second.agentId);
  summaries = await f.queue.listSummaries();
  assert.equal(summaries.find((s) => s.id === second.id)?.sessionArchived, undefined);

  // Manual archive & unarchive persist across restart.
  f.advance(8_000);
  const archivedRes = await f.queue.edit({
    id: second.id,
    revision: second.revision,
    action: 'archive',
  });
  assert.equal(archivedRes.launch.archivedAt, 8_000);
  await f.restart();
  archivedSessions.set(second.agentId, true);
  assert.equal(
    (await f.queue.listSummaries()).find((s) => s.id === second.id)?.sessionArchived,
    true,
  );
  assert.equal(f.store.state.launches.find((l) => l.id === second.id)?.archivedAt, 8_000);
  const unarchivedRes = await f.queue.edit({
    id: second.id,
    revision: archivedRes.launch.revision,
    action: 'unarchive',
  });
  assert.equal(unarchivedRes.launch.archivedAt, null);

  // Batch archive ignores pending schedules and only archives finished records.
  const pendingTarget = { id: pendingLaunch.id, revision: pendingLaunch.revision };
  const staleTarget = { id: second.id, revision: unarchivedRes.launch.revision };
  const batchArch = await f.queue.manageHistory({
    targets: [staleTarget, pendingTarget],
    action: 'archive',
  });
  assert.equal(batchArch.affected, 1);
  assert.equal(f.store.state.launches.find((l) => l.id === pendingLaunch.id)?.status, 'scheduled');

  // Single-item delete and batch delete remove finished records permanently.
  const delFirst = await f.queue.edit({
    id: first.id,
    revision: first.revision,
    action: 'delete',
  });
  assert.equal(delFirst.deleted, true);
  assert.ok(!f.store.state.launches.some((l) => l.id === first.id));

  const stale = await f.queue.manageHistory({ targets: [staleTarget], action: 'delete' });
  assert.equal(stale.affected, 0, 'a stale selection cannot delete a changed record');
  const batchDel = await f.queue.manageHistory({
    targets: [{ id: second.id, revision: staleTarget.revision + 1 }, pendingTarget],
    action: 'delete',
  });
  assert.equal(batchDel.affected, 1);
  assert.deepEqual(
    f.store.state.launches.map((l) => l.id),
    [pendingLaunch.id],
  );
});
