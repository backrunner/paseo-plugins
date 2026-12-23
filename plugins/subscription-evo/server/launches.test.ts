import assert from 'node:assert/strict';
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
});
