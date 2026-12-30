import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, chmod, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { createHostClient } from '@getpaseo/client/node';
import { DaemonRpcError, type DaemonClient } from '@getpaseo/client/internal/daemon-client';
import type { UsageReportEntry } from '@getpaseo/protocol/messages';
import { assertPluginCompatibility } from '@getpaseo/protocol/plugin-requirements';
import { Launch as LaunchSchema, type Launch } from '../shared/model';
import { LaunchNotStarted } from './launches';
import {
  idle,
  inspectBinding,
  inspectLocal,
  LocalBridge,
  PreconditionChanged,
  QuotaLookupError,
  SendNotStarted,
  type Agent,
} from './bridge';

async function temporaryHome(t: { after(fn: () => Promise<void>): void }) {
  const home = await mkdtemp(join(tmpdir(), 'evo-'));
  await writeFile(join(home, 'paseo.pid'), JSON.stringify({ pid: 123, listen: '127.0.0.1:42424' }));
  await writeFile(join(home, 'local-credential'), 'a'.repeat(43), { mode: 0o600 });
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}
function clientFactory() {
  let identity = 'simulation',
    version = '0.16.2',
    overprivileged = false,
    closes = 0;
  const clients: { endpoint: unknown; options: Parameters<typeof createHostClient>[1] }[] = [];
  const sent: unknown[][] = [];
  const features = {
    agentRequestReceipts: true,
    creationLifecycle: true,
    entityMetadata: true,
  };
  const created: Parameters<DaemonClient['createAgent']>[0][] = [];
  const createdWorkspaces: Parameters<DaemonClient['createWorkspace']>[0][] = [];
  const projects = [
    {
      projectId: 'proj-1',
      projectDisplayName: 'Paseo Plugins',
      projectRootPath: '/repo/paseo-plugins',
      projectKind: 'git' as const,
    },
  ];
  const usageRequests: { agentId: string; forceRefresh: boolean }[] = [];
  let sendReceipt: { deliveryStatus?: 'queued' } | undefined;
  const usageReports = new Map<string, UsageReportEntry[]>([
    [
      'a',
      [
        {
          id: 'opaque-account',
          account: {},
          sourceId: 'custom',
          sourceLabel: 'Custom',
          fetchedAt: '2026-11-15T00:00:00Z',
          report: {
            status: 'available',
            windows: [{ id: 'weekly', label: 'Weekly', usedPct: 75 }],
          },
        },
      ],
    ],
  ]);
  const agent = {
    id: 'a',
    provider: 'custom',
    model: null,
    persistence: null,
    lastUserMessageAt: null,
    pendingPermissions: [],
    activeTurn: null,
    status: 'idle',
  } as unknown as Agent;
  const factory: typeof createHostClient = (endpoint, options) => {
    clients.push({ endpoint, options });
    return {
      connect: async () => {
        if (String(endpoint).startsWith('unix://'))
          assert.equal(options.localCredential, undefined);
        else assert.equal(options.localCredential?.(), 'a'.repeat(43));
      },
      close: async () => {
        closes++;
      },
      getConnectionState: () => ({ status: 'connected' }),
      getLastServerInfoMessage: () => ({
        serverId: identity,
        version,
        features,
        permissions: overprivileged
          ? [...options.sessionPermissions!, 'daemon.manage']
          : options.sessionPermissions,
      }),
      fetchAgent: async () => ({ agent: structuredClone(agent) }),
      findWorkspace: async (id: string) => ({ id, name: 'Workspace', workspaceDirectory: '/qa' }),
      listProjects: async () => ({ requestId: 'p', projects }),
      createWorkspace: async (options: Parameters<DaemonClient['createWorkspace']>[0]) => {
        createdWorkspaces.push(options);
        return {
          requestId: 'wc',
          error: null,
          setupTerminalId: null,
          workspace: { id: options.workspaceId ?? 'wks_0123456789abcdef' },
          agent: { id: options.agent?.agentId ?? 'agent-1' },
        };
      },
      createAgent: async (options: Parameters<DaemonClient['createAgent']>[0]) => {
        created.push(options);
        return { id: options.agentId };
      },
      listUsageReports: async (options: { agentId: string; forceRefresh: boolean }) => {
        usageRequests.push(options);
        assert.equal(options.forceRefresh, true);
        assert.ok(usageReports.has(options.agentId), 'Usage must be scoped to a known session');
        return { reports: usageReports.get(options.agentId)! };
      },
      fetchAgentTimeline: async () => ({
        entries: [
          { turnId: 't', item: { type: 'user_message', text: 'x', clientMessageId: 'm' } },
          { turnId: 't', item: { type: 'assistant_message', text: 'done' } },
        ],
      }),
      sendAgentMessage: async (...args: unknown[]) => {
        sent.push(args);
        return sendReceipt;
      },
    } as unknown as ReturnType<typeof createHostClient>;
  };
  return {
    factory,
    clients,
    features,
    sent,
    created,
    createdWorkspaces,
    projects,
    usageRequests,
    usageReports,
    setSendReceipt: (value: { deliveryStatus?: 'queued' } | undefined) => {
      sendReceipt = value;
    },
    agent,
    closes: () => closes,
    setIdentity: (value: string) => {
      identity = value;
    },
    setVersion: (value: string) => {
      version = value;
    },
    elevate: () => {
      overprivileged = true;
    },
  };
}

test('startup waits for the supervisor and reuses one verified read-only connection', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const pid = join(home, 'paseo.pid');
  await writeFile(pid, JSON.stringify({ listen: null, serverId: null }));
  for (const expected of [null, 'simulation']) {
    await assert.rejects(LocalBridge.open(home, expected, mock.factory), /not ready/);
  }
  const listen = '127.0.0.1:42424';
  await writeFile(pid, JSON.stringify({ listen }));
  await assert.rejects(LocalBridge.open(home, null, mock.factory), /identity is not ready/);
  assert.equal(mock.clients.length, 0);
  await writeFile(pid, JSON.stringify({ listen, serverId: 'simulation' }));
  const bridge = await LocalBridge.open(home, null, mock.factory);
  assert.equal(bridge.home, await realpath(home));
  assert.equal(bridge.serverId, 'simulation');
  await bridge.probe();
  await bridge.snapshot('a');
  assert.equal(mock.clients.length, 1);
  assert.deepEqual(mock.clients[0].options.sessionPermissions, ['daemon.read', 'workspace.read']);
  await bridge.close();
  assert.equal(mock.closes(), 1);
});

test(
  'a private owner socket works without the legacy credential and refuses unsafe endpoints',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const home = await temporaryHome(t);
    const socket = join(home, 'owner-0123456789abcdef.sock');
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    t.after(() => server.close());
    await chmod(socket, 0o600);
    const publish = (ownerEndpoint: string) =>
      writeFile(
        join(home, 'paseo.pid'),
        JSON.stringify({ listen: '127.0.0.1:42424', serverId: 'simulation', ownerEndpoint }),
      );
    const mock = clientFactory();
    await publish(socket);
    await rm(join(home, 'local-credential'));
    const bridge = await LocalBridge.open(home, 'simulation', mock.factory);
    await bridge.close();
    assert.equal(mock.clients[0].endpoint, 'unix://' + socket);
    await chmod(socket, 0o666);
    await assert.rejects(inspectLocal(home), /Unsafe local owner/);
    await chmod(socket, 0o600);
    await chmod(home, 0o755);
    await assert.rejects(inspectLocal(home), /Unsafe local owner/);
    await publish('ws://example.com');
    await assert.rejects(inspectLocal(home), /Unsafe local owner/);
  },
);

test('startup rejects a mismatched saved binding or handshake before accessing the queue', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  await writeFile(
    join(home, 'paseo.pid'),
    JSON.stringify({
      listen: '127.0.0.1:42424',
      serverId: 'other',
    }),
  );
  await assert.rejects(LocalBridge.open(home, 'simulation', mock.factory), /Wrong daemon/);
  await writeFile(join(home, 'server-id'), 'simulation\n');
  await assert.rejects(LocalBridge.open(home, null, mock.factory), /Wrong daemon/);
  assert.equal(mock.clients.length, 0);
  await writeFile(join(home, 'server-id'), 'other\n');
  await assert.rejects(LocalBridge.open(home, null, mock.factory), /identity mismatch/);
  assert.equal(mock.closes(), 1);
  assert.equal(mock.sent.length, 0);
});

test('an idle reader reconnects on transport loss even without a subscription error', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let disconnect!: () => void;
  let attached!: () => void;
  let subscribed = new Promise<void>((resolve) => {
    attached = resolve;
  });
  let watchers = 0;
  const factory: typeof createHostClient = (endpoint, options) => {
    const client = mock.factory(endpoint, options);
    let online = true;
    client.getConnectionState = () => ({ status: online ? 'connected' : 'disconnected' });
    client.subscribeConnectionStatus = (listener) => {
      watchers++;
      listener(client.getConnectionState());
      disconnect = () => {
        online = false;
        listener({ status: 'disconnected' });
      };
      return () => {
        watchers--;
      };
    };
    client.observeAgents = () =>
      ({
        subscribe() {
          attached();
          return () => {};
        },
        async release() {},
      }) as unknown as ReturnType<DaemonClient['observeAgents']>;
    return client;
  };
  const bridge = await LocalBridge.open(home, 'simulation', factory);
  bridge.observeAgents({ onSnapshot() {}, onUpsert() {}, onRemove() {} });
  await subscribed;
  subscribed = new Promise<void>((resolve) => {
    attached = resolve;
  });
  disconnect();
  assert.equal(bridge.readerDisconnected, true);
  assert.equal(watchers, 0);
  t.mock.timers.tick(999);
  await assert.rejects(bridge.probe(), /reconnecting/);
  await assert.rejects(bridge.cachedUsageList(), /reconnecting/);
  assert.equal(mock.clients.length, 1);
  t.mock.timers.tick(1);
  await subscribed;
  assert.equal(mock.clients.length, 2);
  assert.equal(watchers, 1);
  assert.equal(bridge.readerDisconnected, false);
  disconnect();
  await bridge.close();
  t.mock.timers.tick(60000);
  assert.equal(mock.clients.length, 2);
  assert.equal(watchers, 0);
});

test('adapter accepts compatible releases, including newer minor and major versions', async (t) => {
  const home = await temporaryHome(t);
  const evoManifest = JSON.parse(
    await readFile(new URL('../paseo-plugin.json', import.meta.url), 'utf8'),
  );
  const legacyManifests = await Promise.all(
    ['session-reference', 'media-preview'].map(async (name) =>
      JSON.parse(
        await readFile(new URL(`../../${name}/paseo-plugin.json`, import.meta.url), 'utf8'),
      ),
    ),
  );
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const version of ['0.21.1', '0.22.0', '0.99.0', '1.0.0']) {
    for (const runtime of ['app', 'daemon'] as const) {
      assertPluginCompatibility({ ...evoManifest, version, runtime });
      for (const manifest of legacyManifests)
        assertPluginCompatibility({ ...manifest, version, runtime });
    }
    const mock = clientFactory();
    mock.setVersion(version);
    assert.deepEqual(await inspectBinding(home, mock.factory), {
      home: await realpath(home),
      serverId: 'simulation',
    });
    assert.equal(mock.clients[0].options.appVersion, pkg.dependencies['@getpaseo/client']);
    assert.equal(mock.closes(), 1);
  }
  for (const version of ['', 'invalid', '0.16.2', '0.18.2', '0.21.0']) {
    assert.throws(() => assertPluginCompatibility({ ...evoManifest, version, runtime: 'daemon' }));
  }
  for (const version of ['', 'invalid', '0.16.1', '0.17.3']) {
    for (const manifest of legacyManifests)
      assert.throws(() => assertPluginCompatibility({ ...manifest, version, runtime: 'daemon' }));
  }
});

test('adapter restricts identity, version and exact permission ceilings with simulated clients', async (t) => {
  const home = await temporaryHome(t);
  for (const change of ['identity', 'version', 'permissions', 'receipts']) {
    const mock = clientFactory();
    if (change === 'identity') mock.setIdentity('different');
    if (change === 'version') mock.setVersion('');
    if (change === 'permissions') mock.elevate();
    if (change === 'receipts') mock.features.agentRequestReceipts = false;
    const bridge = new LocalBridge(home, 'simulation', mock.factory);
    await assert.rejects(bridge.snapshot('a'));
    assert.equal(mock.sent.length, 0);
    assert.ok(mock.closes() > 0);
    await bridge.close();
  }
});

test('scheduled creation preserves default and explicit models, workspace and stable IDs', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  t.after(() => bridge.close());
  const launch: Launch = LaunchSchema.parse({
    id: '62de1179-bdde-486f-b05b-919578ce58a5',
    agentId: '240bd302-dc49-4475-869c-13380fa75790',
    requestId: 'create-test',
    serverId: 'simulation',
    workspaceId: 'workspace',
    workspaceName: 'Workspace',
    directory: '/qa',
    text: 'Start the test',
    at: 0,
    config: {
      provider: 'custom',
      model: null,
      mode: 'plan',
      thinking: 'high',
      options: { safe: true },
    },
    status: 'starting',
    revision: 0,
    problem: null,
    receipt: '',
  });
  for (const model of [null, 'vendor/model']) {
    await bridge.createScheduledAgent(
      { ...launch, config: { ...launch.config, model } },
      () => true,
    );
    assert.deepEqual(mock.clients.at(-1)?.options.sessionPermissions, [
      'daemon.read',
      'workspace.read',
      'workspace.write',
    ]);
    assert.deepEqual(mock.created.at(-1), {
      workspaceId: launch.workspaceId,
      agentId: launch.agentId,
      clientMessageId: launch.id,
      idempotencyKey: launch.id,
      initialPrompt: launch.text,
      config: {
        cwd: launch.directory,
        provider: 'custom',
        model: model ?? undefined,
        modeId: 'plan',
        thinkingOptionId: 'high',
        providerOptions: { safe: true },
      },
    });
  }
  assert.equal(mock.closes(), 2);
  mock.features.creationLifecycle = false;
  await assert.rejects(bridge.launchWorkspace('workspace'), /does not support scheduled/);
  await assert.rejects(
    bridge.createScheduledAgent(launch, () => true),
    /connection/,
  );
  assert.equal(mock.created.length, 2, 'Do not fall back to an unkeyed creation');
});

test('scheduled new-workspace creation supports local, worktree branch-off, and change-request checkout with idempotent IDs', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  t.after(() => bridge.close());

  assert.deepEqual(await bridge.launchProject('proj-1'), {
    name: 'Paseo Plugins',
    rootPath: '/repo/paseo-plugins',
    kind: 'git',
  });
  assert.equal(await bridge.launchProject('missing'), null);

  const baseLaunch = {
    id: '62de1179-bdde-486f-b05b-919578ce58a5',
    agentId: '240bd302-dc49-4475-869c-13380fa75790',
    requestId: 'nw-create-test',
    serverId: 'simulation',
    workspaceId: 'wks_0123456789abcdef',
    workspaceName: 'Paseo Plugins',
    directory: '/repo/paseo-plugins',
    text: 'Run overnight audit',
    at: 0,
    config: {
      provider: 'codex',
      model: 'gpt-5.4',
      mode: 'full-access',
      thinking: 'high',
      options: { fast_mode: true },
      metadata: { 'agent.tag': 'nightly' },
    },
    status: 'starting' as const,
    revision: 0,
    problem: null,
    receipt: '',
  };

  await bridge.createScheduledAgent(
    LaunchSchema.parse({
      ...baseLaunch,
      newWorkspace: {
        projectId: 'proj-1',
        projectName: 'Paseo Plugins',
        rootPath: '/repo/paseo-plugins',
        isolation: 'worktree',
        baseRef: { type: 'branch', name: 'refs/remotes/origin/main' },
        branch: 'feat/overnight',
        metadata: { 'issues.id': 'ENG-9' },
      },
    }),
    () => true,
  );
  assert.deepEqual(mock.createdWorkspaces.at(-1), {
    workspaceId: 'wks_0123456789abcdef',
    idempotencyKey: baseLaunch.id,
    metadata: { 'issues.id': 'ENG-9' },
    source: {
      kind: 'worktree',
      cwd: '/repo/paseo-plugins',
      projectId: 'proj-1',
      action: 'branch-off',
      refName: 'refs/remotes/origin/main',
      branchName: 'feat/overnight',
    },
    agent: {
      agentId: baseLaunch.agentId,
      clientMessageId: baseLaunch.id,
      initialPrompt: baseLaunch.text,
      metadata: { 'agent.tag': 'nightly' },
      config: {
        cwd: '/repo/paseo-plugins',
        provider: 'codex',
        model: 'gpt-5.4',
        modeId: 'full-access',
        thinkingOptionId: 'high',
        providerOptions: { fast_mode: true },
      },
    },
  });

  await bridge.createScheduledAgent(
    LaunchSchema.parse({
      ...baseLaunch,
      newWorkspace: {
        projectId: 'proj-1',
        projectName: 'Paseo Plugins',
        rootPath: '/repo/paseo-plugins',
        isolation: 'worktree',
        baseRef: { type: 'change-request', number: 42 },
        branch: null,
        metadata: {},
      },
    }),
    () => true,
  );
  assert.deepEqual(mock.createdWorkspaces.at(-1)?.source, {
    kind: 'worktree',
    cwd: '/repo/paseo-plugins',
    projectId: 'proj-1',
    action: 'checkout',
    checkoutSource: { kind: 'change_request', number: 42 },
  });

  mock.features.entityMetadata = false;
  await bridge.createScheduledAgent(
    LaunchSchema.parse({
      ...baseLaunch,
      newWorkspace: {
        projectId: 'proj-1',
        projectName: 'Paseo Plugins',
        rootPath: '/repo/paseo-plugins',
        isolation: 'local',
        baseRef: null,
        branch: null,
        metadata: { 'issues.id': 'ignored-on-legacy' },
      },
    }),
    () => true,
  );
  assert.deepEqual(mock.createdWorkspaces.at(-1)?.source, {
    kind: 'directory',
    path: '/repo/paseo-plugins',
    projectId: 'proj-1',
  });
  assert.equal('metadata' in (mock.createdWorkspaces.at(-1) ?? {}), false);
  assert.equal('metadata' in (mock.createdWorkspaces.at(-1)?.agent ?? {}), false);
  assert.equal(mock.clients.length, 4);
  for (const client of mock.clients.slice(1)) {
    assert.deepEqual(client.options.sessionPermissions, [
      'daemon.read',
      'workspace.read',
      'workspace.write',
      'workspace.manage',
    ]);
  }
  const denied = new LocalBridge(home, 'simulation', (endpoint, options) => {
    const client = mock.factory(endpoint, options);
    client.createWorkspace = async () => {
      throw new DaemonRpcError({
        requestId: 'wc',
        requestType: 'workspace.create.request',
        error: 'Session is not authorized for workspace.create.request',
        code: 'access_denied',
      });
    };
    return client;
  });
  t.after(() => denied.close());
  await assert.rejects(
    denied.createScheduledAgent(
      LaunchSchema.parse({
        ...baseLaunch,
        newWorkspace: {
          projectId: 'proj-1',
          projectName: 'Paseo Plugins',
          rootPath: baseLaunch.directory,
          isolation: 'local',
        },
      }),
      () => true,
    ),
    (error) => error instanceof LaunchNotStarted && error.problem === 'permission',
  );
});

test('adapter normalizes quota, verifies history and uses an isolated writer with a stable message ID', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  assert.deepEqual(await inspectBinding(home, mock.factory), {
    home: await realpath(home),
    serverId: 'simulation',
  });
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  assert.equal((await bridge.usage('a'))[0].windows[0].remaining, 25);
  assert.deepEqual(await bridge.userMessageIds('a'), { latest: ['m'], recent: ['m'] });
  const snapshot = await bridge.snapshot('a');
  await bridge.send('a', 'hello', 'stable-id', snapshot, () => true);
  assert.deepEqual(mock.sent, [
    ['a', 'hello', { messageId: 'stable-id', activeTurnBehavior: 'steer' }],
  ]);
  assert.deepEqual(mock.clients.at(-1)?.options.sessionPermissions, [
    'daemon.read',
    'workspace.read',
    'workspace.write',
  ]);
  assert.deepEqual(mock.clients[0].options.sessionPermissions, ['daemon.read', 'workspace.read']);
  await bridge.close();
  assert.equal(mock.closes(), mock.clients.length);
});
test('quota requests select each target session rather than another session or all providers', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  for (const [provider, remaining] of [
    ['codex', 0],
    ['claude', 86],
  ] as const) {
    mock.usageReports.set(`${provider}-session`, [
      {
        id: `${provider}:account`,
        account: {},
        sourceId: provider,
        sourceLabel: provider,
        fetchedAt: '2026-11-15T00:00:00Z',
        report: {
          status: 'available',
          windows: [{ id: 'weekly', label: 'Weekly', remainingPct: remaining }],
        },
      },
    ]);
  }
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  assert.equal((await bridge.usage('codex-session'))[0].windows[0].remaining, 0);
  const claude = await bridge.usage('claude-session');
  assert.equal(claude.length, 1);
  assert.equal(claude[0].id, 'claude:account');
  assert.equal(claude[0].windows[0].remaining, 86);
  assert.deepEqual(mock.usageRequests, [
    { agentId: 'codex-session', forceRefresh: true },
    { agentId: 'claude-session', forceRefresh: true },
  ]);
  await bridge.close();
});

test('unloaded sessions can refresh only their single bound report without dropping the reader', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const original = mock.usageReports.get('a')![0];
  let reports = [original];
  let failure = 'Unknown agent: a';
  let refreshes = 0;
  const bridge = new LocalBridge(home, 'simulation', (...args) => {
    const client = mock.factory(...args);
    client.listUsageReports = async (options) => {
      if (options?.agentId) {
        assert.deepEqual(options, { agentId: 'a', forceRefresh: true });
        throw new Error(failure);
      }
      assert.deepEqual(options, { reportIds: [original.id], forceRefresh: true });
      refreshes++;
      return { requestId: 'r', reports };
    };
    return client;
  });
  const seen: string[] = [];
  bridge.setUsageSink((entries) => seen.push(...entries.map((entry) => entry.id)));
  await assert.rejects(bridge.usage('a'), { reason: 'quota-session-unloaded' });
  assert.equal(refreshes, 0);
  assert.equal((await bridge.usage('a', original.id))[0].windows[0].remaining, 25);
  const other = { ...original, id: 'different-account' };
  for (reports of [[], [other], [original, other]]) {
    await assert.rejects(
      bridge.usage('a', original.id),
      (error) => error instanceof QuotaLookupError && error.reason === 'quota-report-missing',
    );
  }
  assert.deepEqual(seen, [original.id]);
  assert.equal(mock.clients.length, 1);
  assert.equal(mock.closes(), 0);
  for (failure of ['Unknown agent: another', '401 unauthorized', 'request timeout']) {
    await assert.rejects(bridge.usage('a', original.id), { message: failure });
  }
  assert.equal(refreshes, 4);
  await bridge.close();
});

test('adapter retains every scoped limit, supports week-only reports and does not infer recovery from reset time', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const entry = mock.usageReports.get('a')![0];
  entry.report = {
    status: 'available',
    windows: [
      { id: 'five_hour', label: '5h', usedPct: 0, resetsAt: '2000-01-01T00:00:00Z' },
      { id: 'weekly', label: 'Week', remainingPct: 50 },
      {
        id: 'weekly_model_fable',
        label: 'Weekly · Fable',
        usedPct: 100,
        resetsAt: '2000-01-01T00:00:00Z',
      },
      { id: 'weekly_surface_code', label: 'Weekly · Code', usedPct: 10 },
    ],
  };
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  assert.deepEqual((await bridge.usage('a'))[0].windows, [
    { id: 'five_hour', remaining: 100 },
    { id: 'weekly', remaining: 50 },
    { id: 'weekly_model_fable', remaining: 0 },
    { id: 'weekly_surface_code', remaining: 90 },
  ]);
  entry.report.windows = [{ id: 'weekly', label: 'Week', remainingPct: 50 }];
  assert.deepEqual((await bridge.usage('a'))[0].windows, [{ id: 'weekly', remaining: 50 }]);
  for (const window of [
    { usedPct: 100, remainingPct: 80 },
    { usedPct: -1, remainingPct: 80 },
    { usedPct: 50, remainingPct: 101 },
    { usedPct: NaN },
    {},
  ]) {
    entry.report.windows = [{ id: 'weekly', label: 'Week', ...window }];
    assert.equal((await bridge.usage('a'))[0].windows[0].remaining, null);
  }
  await bridge.close();
});

test('adapter preserves typed authentication failures and never reuses a last successful report', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const entry = mock.usageReports.get('a')![0];
  assert.equal(entry.report.status, 'available');
  entry.lastSuccessful = { fetchedAt: entry.fetchedAt, report: entry.report };
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  for (const problem of [
    { kind: 'expired', expiresAt: '2026-11-14T00:00:00Z' },
    { kind: 'rejected', status: 401 },
    { kind: 'rejected', status: 403 },
  ] as const) {
    entry.report = { status: 'unavailable', problem };
    const report = (await bridge.usage('a'))[0];
    assert.equal(report.available, false);
    assert.equal(report.problem, 'auth');
    assert.deepEqual(report.windows, []);
  }
  for (const report of [
    { status: 'unavailable', problem: { kind: 'no_quota', detail: 'No report' } },
    { status: 'error', error: 'Timeout' },
  ] as const) {
    entry.report = report;
    const quota = (await bridge.usage('a'))[0];
    assert.equal(quota.problem, 'unavailable');
    assert.deepEqual(quota.windows, []);
  }
  entry.report = { status: 'error', error: 'HTTP 401 authentication failed' };
  assert.equal((await bridge.usage('a'))[0].problem, 'auth');
  await bridge.close();
});

test('adapter rejects a busy session, a changed fingerprint and a revoked send', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  const snapshot = await bridge.snapshot('a');
  mock.agent.status = 'running';
  await assert.rejects(
    bridge.send('a', 'x', 'm', snapshot, () => true),
    PreconditionChanged,
  );
  mock.agent.status = 'idle';
  mock.agent.lastUserMessageAt = 'new';
  await assert.rejects(
    bridge.send('a', 'x', 'm', snapshot, () => true),
    PreconditionChanged,
  );
  mock.agent.lastUserMessageAt = null;
  await assert.rejects(
    bridge.send('a', 'x', 'm', snapshot, () => false),
    PreconditionChanged,
  );
  assert.equal(mock.sent.length, 0);
  await bridge.close();
});
test('a writer losing receipt support fails before the message RPC', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  t.after(() => bridge.close());
  const snapshot = await bridge.snapshot('a');
  mock.features.agentRequestReceipts = false;
  await assert.rejects(
    bridge.send('a', 'x', 'm', snapshot, () => true, 'at'),
    SendNotStarted,
  );
  assert.equal(mock.sent.length, 0);
  assert.equal(mock.closes(), 1);
});
test('delivery refuses a snapshot from another conversation even when all other fields match', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  const snapshot = await bridge.snapshot('a');
  await assert.rejects(
    bridge.send('a', 'x', 'm', { ...snapshot, id: 'other' }, () => true),
    PreconditionChanged,
  );
  mock.agent.id = 'other';
  await assert.rejects(
    bridge.send('a', 'x', 'm', snapshot, () => true),
    PreconditionChanged,
  );
  assert.equal(mock.sent.length, 0);
  await bridge.close();
});
test('timed delivery steers a busy conversation despite new input, without clearing permissions', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  const snapshot = await bridge.snapshot('a');
  mock.agent.status = 'running';
  mock.agent.activeTurn = { turnId: 'active', startedAt: null };
  mock.agent.lastUserMessageAt = 'new input';
  await bridge.send('a', 'deadline', 'timed-id', snapshot, () => true, 'at');
  assert.deepEqual(mock.sent, [
    ['a', 'deadline', { messageId: 'timed-id', activeTurnBehavior: 'steer' }],
  ]);
  for (const change of [
    'permission',
    'model',
    'revoked',
    'identity',
    'archived',
    'internal',
    'unavailable',
  ]) {
    const original = structuredClone(mock.agent);
    if (change === 'permission')
      mock.agent.pendingPermissions = [{ id: 'p' }] as Agent['pendingPermissions'];
    if (change === 'model') mock.agent.model = 'other';
    if (change === 'identity') mock.agent.id = 'other';
    if (change === 'archived') mock.agent.archivedAt = 'now';
    if (change === 'internal') mock.agent.internal = true;
    if (change === 'unavailable') mock.agent.providerUnavailable = true;
    await assert.rejects(
      bridge.send('a', 'x', 'm', snapshot, () => change !== 'revoked', 'at'),
      PreconditionChanged,
      change,
    );
    Object.assign(mock.agent, original);
  }
  assert.equal(mock.sent.length, 1);
  await bridge.close();
});
test('local binding refuses remote addresses, readable credentials and symlinks without opening a client', async (t) => {
  const home = await temporaryHome(t);
  await writeFile(join(home, 'paseo.pid'), JSON.stringify({ listen: 'example.com:42424' }));
  await assert.rejects(inspectLocal(home), /local daemon/);
  await writeFile(join(home, 'paseo.pid'), JSON.stringify({ listen: '127.0.0.1:42424' }));
  await chmod(join(home, 'local-credential'), 0o644);
  await assert.rejects(inspectLocal(home), /credential/);
  await rm(join(home, 'local-credential'));
  await writeFile(join(home, 'other'), 'a'.repeat(43), { mode: 0o600 });
  await symlink(join(home, 'other'), join(home, 'local-credential'));
  await assert.rejects(inspectLocal(home), /credential/);
});

test('idle treats idle-closed sessions as ready and send preserves queued deliveryStatus receipt', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  assert.equal(idle({ ...mock.agent, status: 'closed' }), true);
  assert.equal(idle({ ...mock.agent, status: 'running' }), false);
  assert.equal(idle({ ...mock.agent, status: 'initializing' }), false);

  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  t.after(() => bridge.close());

  const snapshot = await bridge.snapshot('a');
  mock.setSendReceipt({ deliveryStatus: 'queued' });
  const sendRes = await bridge.send('a', 'queued steer', 'm-q', snapshot, () => true, 'at');
  assert.deepEqual(sendRes, { queued: true });
});

test('a newly fetched but previously measured quota report cannot unlock continuation', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  const bridge = new LocalBridge(home, 'simulation', mock.factory);
  t.after(() => bridge.close());
  const entry = mock.usageReports.get('a')![0];
  assert.equal(entry.report.status, 'available');
  entry.report.observedAt = '2026-11-14T23:50:00Z';
  assert.equal((await bridge.usage('a'))[0].fetchedAt, Date.parse(entry.report.observedAt));
  entry.report.observedAt = 'invalid';
  assert.ok(Number.isNaN((await bridge.usage('a'))[0].fetchedAt));
});

test('observeAgents subscribes to status.usage_report_changed and forwards manual quota updates immediately', async (t) => {
  const home = await temporaryHome(t);
  const mock = clientFactory();
  (mock.features as Record<string, boolean>).usageReportUpdates = true;
  let subscribedEvents: string[] = [];
  let rawHandler: ((msg: unknown) => void) | null = null;
  let usageReleased = 0;
  let ready!: () => void;
  const attached = new Promise<void>((resolve) => {
    ready = resolve;
  });

  const factory: typeof createHostClient = (endpoint, options) => {
    const client = mock.factory(endpoint, options);
    client.subscribeConnectionStatus = () => () => {};
    client.observeAgents = () =>
      ({
        subscribe() {
          ready();
          return () => {};
        },
        async release() {},
      }) as unknown as ReturnType<DaemonClient['observeAgents']>;
    client.observeEvents = ((events: string[]) => {
      subscribedEvents = events;
      return {
        subscribe() {
          return () => {};
        },
        async release() {
          usageReleased++;
        },
      };
    }) as unknown as DaemonClient['observeEvents'];
    client.subscribeRawMessages = ((handler: (msg: unknown) => void) => {
      rawHandler = handler;
      return () => {
        rawHandler = null;
      };
    }) as unknown as DaemonClient['subscribeRawMessages'];
    return client;
  };

  const bridge = await LocalBridge.open(home, 'simulation', factory);
  const received: UsageReportEntry[] = [];
  bridge.setUsageSink((entries) => {
    received.push(...entries);
  });
  const stop = bridge.observeAgents({ onSnapshot() {}, onUpsert() {}, onRemove() {} });
  await attached;

  assert.deepEqual(subscribedEvents, ['status.usage_report_changed']);
  assert.ok(rawHandler);

  const pushedReport: UsageReportEntry = {
    id: 'antigravity:acct',
    account: {},
    sourceId: 'antigravity',
    sourceLabel: 'Antigravity',
    refresh: 'manual',
    fetchedAt: '2026-12-19T20:00:00Z',
    report: {
      status: 'available',
      windows: [{ id: 'gemini-5h', label: 'Gemini · 5h', usedPct: 12.5, remainingPct: 87.5 }],
    },
  };
  (rawHandler as (msg: unknown) => void)({
    type: 'status',
    payload: { status: 'usage_report_changed', report: pushedReport },
  });

  assert.equal(received.length, 1);
  assert.equal(received[0]!.id, 'antigravity:acct');

  stop();
  assert.equal(rawHandler, null);
  assert.equal(usageReleased, 1);
  await bridge.close();
});

test('conversationArchivedState reads Paseo entity metadata safely without scanning disk and fails open on errors', async (t) => {
  const home = await temporaryHome(t);
  await writeFile(
    join(home, 'paseo.pid'),
    JSON.stringify({ pid: 123, listen: '127.0.0.1:42424', serverId: 'simulation' }),
  );
  let workspaceReads = 0;
  let throwOnFetch = false;
  const agentMap = new Map<
    string,
    { id: string; workspaceId: string; archivedAt: string | null } | null
  >([
    ['agent-active-1', { id: 'agent-active-1', workspaceId: 'ws-open', archivedAt: null }],
    ['agent-active-2', { id: 'agent-active-2', workspaceId: 'ws-open', archivedAt: null }],
    [
      'agent-archived',
      { id: 'agent-archived', workspaceId: 'ws-open', archivedAt: '2026-12-20T00:00:00Z' },
    ],
    [
      'agent-ws-archived',
      { id: 'agent-ws-archived', workspaceId: 'ws-archived', archivedAt: null },
    ],
    ['agent-deleted', null],
  ]);
  const workspaceMap = new Map<string, { id: string; archivingAt?: string | null } | null>([
    ['ws-open', { id: 'ws-open', archivingAt: null }],
    ['ws-archived', null],
  ]);

  const base = clientFactory();
  const factory: typeof createHostClient = (endpoint, options) => {
    const client = base.factory(endpoint, options);
    client.fetchAgent = (async ({ agentId }: { agentId: string }) => {
      if (throwOnFetch && agentId === 'agent-active-1') throw new Error('Transient IPC timeout');
      const found = agentMap.get(agentId);
      return found ? { agent: found as unknown as Agent } : null;
    }) as unknown as DaemonClient['fetchAgent'];
    client.fetchWorkspace = (async (wsId: string) => {
      workspaceReads++;
      return workspaceMap.get(wsId) ?? null;
    }) as unknown as DaemonClient['fetchWorkspace'];
    return client;
  };

  const bridge = await LocalBridge.open(home, 'simulation', factory);
  const result = await bridge.conversationArchivedState([
    { agentId: 'agent-active-1', workspaceId: 'ws-open' },
    { agentId: 'agent-active-2', workspaceId: 'ws-open' },
    { agentId: 'agent-archived', workspaceId: 'ws-open' },
    { agentId: 'agent-ws-archived', workspaceId: 'ws-archived' },
    { agentId: 'agent-deleted', workspaceId: 'ws-open' },
  ]);

  assert.equal(result.get('agent-active-1'), false);
  assert.equal(result.get('agent-active-2'), false);
  assert.equal(result.get('agent-archived'), true);
  assert.equal(result.get('agent-ws-archived'), true);
  assert.equal(result.get('agent-deleted'), true);
  assert.equal(
    workspaceReads,
    2,
    'Deduplicates workspace checks across conversations in the same workspace',
  );

  throwOnFetch = true;
  const failedResult = await bridge.conversationArchivedState([
    { agentId: 'agent-active-1', workspaceId: 'ws-open' },
    { agentId: 'agent-archived', workspaceId: 'ws-open' },
  ]);
  assert.equal(failedResult.has('agent-active-1'), false);
  assert.equal(failedResult.get('agent-archived'), true);
  assert.equal(base.closes(), 0, 'an individual lookup error must not close the scheduler reader');

  await bridge.close();
});
