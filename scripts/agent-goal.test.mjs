import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import { relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const pluginRoot = fileURLToPath(new URL('../plugins/agent-goal', import.meta.url));
const pluginRequire = createRequire(resolve(pluginRoot, 'package.json'));
const ts = pluginRequire('typescript');

const hostModules = [
  '@getpaseo/plugin',
  '@getpaseo/plugin/client',
  '@getpaseo/plugin/client/ui',
  '@getpaseo/plugin/server',
  'zod',
];

async function compileBundle(
  target,
  entry = target === 'client' ? 'index.client.tsx' : 'index.server.ts',
) {
  const result = await build({
    entryPoints: [resolve(pluginRoot, entry)],
    bundle: true,
    format: 'cjs',
    jsx: 'automatic',
    platform: target === 'server' ? 'node' : 'neutral',
    target: target === 'server' ? 'node20' : 'es2020',
    mainFields: target === 'client' ? ['module', 'main'] : undefined,
    supported: target === 'client' ? { 'async-await': false } : undefined,
    external:
      target === 'client'
        ? [...hostModules, 'react', 'react/jsx-runtime', 'react-native', '@tanstack/react-query']
        : hostModules,
    metafile: true,
    logLevel: 'silent',
    treeShaking: true,
    write: false,
  });

  if (result.warnings.length) {
    throw new Error(result.warnings.map((w) => w.text).join('\n'));
  }

  for (const [filePath, details] of Object.entries(result.metafile.inputs)) {
    const local = relative(pluginRoot, resolve(filePath));
    if (local.startsWith('..') || local.includes('node_modules')) continue;
    const owner = local.startsWith('shared/') ? 'shared' : target;
    if (target === 'client' && local.startsWith('server/')) {
      throw new Error(`Server code imported in client bundle: ${local}`);
    }
    if (target === 'server' && local.startsWith('client/')) {
      throw new Error(`Client code imported in server bundle: ${local}`);
    }
    for (const edge of details.imports) {
      if (owner !== 'server' && isBuiltin(edge.path)) {
        throw new Error(`Node builtin "${edge.path}" imported in ${owner}: ${local}`);
      }
      if (
        owner !== 'client' &&
        /^(react|react-native|@tanstack\/react-query)(\/|$)/.test(edge.path)
      ) {
        throw new Error(`UI dependency "${edge.path}" imported in ${owner}: ${local}`);
      }
    }
    if (owner === 'client') {
      const source = await readFile(resolve(filePath), 'utf8');
      if (/document\.|window\.|localStorage|navigator\.|className=|onClick=/.test(source)) {
        throw new Error(`Browser-only pattern in ${local}`);
      }
      const ast = ts.createSourceFile(
        filePath,
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const visit = (node) => {
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          /^[a-z]/.test(node.tagName.getText(ast))
        ) {
          throw new Error(`HTML element <${node.tagName.getText(ast)}> in ${local}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  }

  return result.outputFiles[0].text;
}

function evalBundle(code, requireFn, exportName = 'default') {
  const context = {
    console,
    process,
    Buffer,
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    structuredClone,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  };
  context.global = context;
  const factory = vm.runInNewContext(
    `(function(require) { const module = { exports: {} }; const exports = module.exports; ${code}\nreturn module.exports; })`,
    context,
  );
  return factory(requireFn)[exportName];
}

const mockTheme = {
  colors: {
    surface0: '#101014',
    surface1: '#18181f',
    surface2: '#22222c',
    border: '#2e2e3d',
    foreground: '#f4f4f8',
    foregroundMuted: '#9c9cb2',
    accent: '#6e56cf',
    accentForeground: '#ffffff',
    statusSuccess: '#30a46c',
    statusWarning: '#f5a623',
    statusDanger: '#e5484d',
  },
  fontSize: {
    sm: 12,
    base: 14,
    lg: 16,
    xl: 20,
    '2xl': 24,
    '3xl': 28,
    '4xl': 32,
    content: 15,
    code: 13,
  },
};

test('agent-goal server and client bundles compile cleanly and satisfy Paseo runtime boundaries', async () => {
  const serverCode = await compileBundle('server');
  const clientCode = await compileBundle('client');
  assert.ok(serverCode.length > 500);
  assert.ok(clientCode.length > 500);
});

test('agent-goal server bundle registers RPCs, settings, hooks, and injects goal_manager tool across providers', async () => {
  const serverCode = await compileBundle('server');
  const zod = pluginRequire('zod');

  const registeredHandlers = new Map();
  const registeredHooks = new Map();
  let registeredSettingsDef = null;

  const contributeServer = evalBundle(serverCode, (id) => {
    if (id === 'zod') return zod;
    if (id === '@getpaseo/plugin') {
      return {
        defineRpc: (def) => def,
        defineSettings: (def) => def,
      };
    }
    if (id === '@getpaseo/plugin/server') {
      return {
        defineAgentTool: (def) => def,
        spawnProcess: () => {
          throw new Error('unexpected spawn');
        },
        terminateProcess: async () => {},
      };
    }
    return pluginRequire(id);
  });

  const cleanup = contributeServer({
    registerSettings(def) {
      registeredSettingsDef = def;
      return {
        read: async () => ({ status: 'ready', revision: 'rev1', values: def.schema.parse({}) }),
        subscribe: () => () => {},
      };
    },
    handle(contract, handler) {
      registeredHandlers.set(contract.name, handler);
    },
    addHook(name, handler) {
      registeredHooks.set(name, handler);
      return () => registeredHooks.delete(name);
    },
    notifications: {
      send: async () => ({ status: 'sent' }),
    },
  });

  assert.ok(registeredSettingsDef);
  assert.ok(registeredHandlers.has('goal.inspect'));
  assert.ok(registeredHandlers.has('goal.mutate'));
  assert.ok(registeredHandlers.has('goal.workspace_inspect'));
  assert.ok(registeredHooks.has('agent.open.before'));
  assert.ok(registeredHooks.has('agent.turn.before'));
  assert.ok(registeredHooks.has('agent.turn.after'));

  const openHook = registeredHooks.get('agent.open.before');
  for (const provider of ['codex', 'claude', 'antigravity']) {
    const modified = await openHook({
      request: {
        agentId: `ag_${provider}`,
        workspaceId: 'ws_1',
        provider,
        cwd: '/tmp',
        reason: 'create',
        purpose: 'interactive',
        title: null,
        background: false,
        labels: {},
        metadata: {},
        capabilities: {
          tools: true,
          disabledTools: [],
          appendSystemPrompt: true,
          mcpServers: true,
        },
        tools: [],
        env: {},
        mcpServers: {},
      },
    });
    assert.ok(modified, `hook modifies interactive ${provider} open request`);
    assert.equal(modified.tools.length, 1);
    assert.equal(modified.tools[0].name, 'goal_manager');
    assert.equal(modified.tools[0].title, 'Manage Session Goal');
    assert.doesNotMatch(modified.tools[0].description, /[\u4e00-\u9fff]/);
    assert.equal(modified.appendSystemPrompt.length, 1);
    assert.ok(
      modified.appendSystemPrompt[0].length <= 450,
      `system prompt guidance stays compact (${modified.appendSystemPrompt[0].length} chars)`,
    );
    assert.doesNotMatch(modified.appendSystemPrompt[0], /[\u4e00-\u9fff]/);

    // Repeated open (refresh/resume) never duplicates tools or prompt guidance
    const reopened = await openHook({
      request: {
        ...modified,
        agentId: `ag_${provider}`,
        workspaceId: 'ws_1',
        provider,
        cwd: '/tmp',
        reason: 'refresh',
        purpose: 'interactive',
        title: null,
        background: false,
        labels: {},
        metadata: {},
        capabilities: {
          tools: true,
          disabledTools: [],
          appendSystemPrompt: true,
          mcpServers: true,
        },
        env: {},
        mcpServers: {},
      },
    });
    assert.equal(reopened.tools.length, 1);
    assert.equal(reopened.appendSystemPrompt.length, 1);
  }

  cleanup();
});

test('independent goal caches follow host changes at idle and recover missed changes on reconnect', async (t) => {
  const { QueryClient, QueryClientProvider } = pluginRequire('@tanstack/react-query');
  const GoalCoordinator = evalBundle(
    await compileBundle('server', 'server/goal-coordinator.ts'),
    pluginRequire,
    'GoalCoordinator',
  );
  const hooks = await compileBundle('client', 'client/hooks.ts');
  const coordinator = new GoalCoordinator();
  const agentId = 'agent_1';
  let agent = { id: agentId, hostId: 'host1', provider: 'test', status: 'idle', metadata: {} };
  const devices = [];
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({ agent }),
        async setMetadata(patch) {
          const metadata = { ...agent.metadata };
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete metadata[key];
            else metadata[key] = structuredClone(value);
          }
          agent = { ...agent, metadata };
          for (const device of devices) {
            if (device.online) device.publish(agent);
          }
        },
      }),
    },
  };

  // Only the host transport is simulated. Each client runs the actual hook,
  // with two observers sharing its own React Query cache.
  function mount() {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const listeners = new Set();
    const device = {
      online: true,
      reads: 0,
      writes: 0,
      local: agent,
      cache,
      publish(value) {
        device.local = value;
        for (const notify of listeners) notify();
      },
      setOnline(online) {
        device.online = online;
        // Do not replay missed metadata. The host may reconnect with a stale summary.
        device.publish({ ...device.local });
      },
    };
    devices.push(device);
    const host = {
      useHosts: () => [{ serverId: agent.hostId, status: device.online ? 'online' : 'offline' }],
      useAgent: (_, select) =>
        select(
          React.useSyncExternalStore(
            (notify) => {
              listeners.add(notify);
              return () => listeners.delete(notify);
            },
            () => device.local,
          ),
        ),
      useRpc:
        ({ name }) =>
        async (input) => {
          assert.ok(device.online);
          if (name === 'goal.inspect') {
            device.reads++;
            return coordinator.inspectRpc(paseo, input.agentId);
          }
          assert.equal(name, 'goal.mutate');
          device.writes++;
          const reply = await coordinator.mutateRpc(paseo, input);
          if (device.dropReply) throw new Error('lost response');
          if (device.holdReply) await device.holdReply;
          return reply;
        },
    };
    const useGoal = evalBundle(
      hooks,
      (id) => (id === '@getpaseo/plugin/client' ? host : pluginRequire(id)),
      'useGoalController',
    );
    function Surface({ name }) {
      device[name] = useGoal(agentId);
      return null;
    }
    device.tree = TestRenderer.create(
      React.createElement(
        QueryClientProvider,
        { client: cache },
        React.createElement(Surface, { name: 'pill' }),
        React.createElement(Surface, { name: 'card' }),
      ),
    );
    return device;
  }

  t.after(async () => {
    await act(async () => {
      for (const device of devices) device.tree.unmount();
    });
    for (const device of devices) device.cache.clear();
    coordinator.dispose();
  });
  async function step(action) {
    await act(action);
    // Flush TanStack's scheduled observer notifications after React effects.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  let desktop, phone;
  await step(async () => {
    desktop = mount();
    phone = mount();
  });
  await step(async () => {
    for (const [operation, fault] of [
      [{ type: 'start', objective: 'clear' }, 'invalid_objective'],
      [{ type: 'append', addition: 'a'.repeat(2001) }, 'invalid_addition'],
      [
        { type: 'start', objective: 'Valid', checklistTitles: Array(25).fill('Step') },
        'invalid_checklist',
      ],
      [{ type: 'checklist_add', title: 'a'.repeat(281) }, 'invalid_checklist'],
    ]) {
      const result = await desktop.card.mutate(operation);
      assert.equal(result.fault, fault);
    }
    assert.equal(desktop.writes, 0, 'invalid edits never reach the host');
  });
  await step(async () => {
    await desktop.card.mutate({
      type: 'start',
      objective: 'Original',
      checklistTitles: ['one', 'two'],
    });
  });
  assert.equal(phone.pill.snapshot.goal.objective, 'Original');
  const staleMutate = phone.card.mutate;
  const reads = phone.reads;
  await step(async () => {
    await desktop.card.mutate({ type: 'replace', objective: 'Changed' });
  });
  assert.equal(phone.pill.snapshot.goal.objective, 'Changed');
  assert.equal(phone.reads, reads + 1, 'one read for both mounted surfaces');
  await step(async () => {
    const result = await staleMutate({ type: 'replace', objective: 'Stale edit' });
    assert.equal(result.fault, 'goal_conflict');
  });
  assert.equal(phone.card.snapshot.goal.objective, 'Changed');
  const { goal, checklist } = desktop.card.snapshot;
  await step(async () => {
    await coordinator.reportAgentProgress({
      paseo,
      agentId,
      goalId: goal.id,
      checklist: [checklist[0], { ...checklist[1], title: 'renamed' }],
      signal: coordinator.signal,
    });
  });
  assert.equal(phone.card.snapshot.checklist[1].title, 'renamed');
  await step(async () => {
    phone.setOnline(false);
  });
  await step(async () => {
    await desktop.card.mutate({ type: 'append', addition: 'Missed' });
  });
  assert.equal(phone.card.snapshot.goal.objective, 'Changed');
  await step(async () => {
    phone.setOnline(true);
  });
  assert.equal(phone.card.snapshot.goal.objective, 'Changed\n\nMissed');
  phone.dropReply = true;
  await step(async () => {
    const ack = await phone.pill.mutate({ type: 'append', addition: 'Once' });
    assert.equal(ack.fault, 'delivery_unconfirmed');
  });
  assert.equal(phone.writes, 2, 'the dropped reply is never retried');
  assert.equal(phone.card.snapshot.goal.objective, 'Changed\n\nMissed\n\nOnce');
  assert.equal(desktop.card.snapshot.goal.objective, phone.card.snapshot.goal.objective);
  phone.dropReply = false;
  const delayed = Promise.withResolvers();
  phone.holdReply = delayed.promise;
  let pending;
  await step(async () => {
    pending = phone.card.mutate({ type: 'replace', objective: 'Earlier edit' });
  });
  assert.equal(desktop.card.snapshot.goal.objective, 'Earlier edit');
  await step(async () => {
    await desktop.card.mutate({ type: 'replace', objective: 'Latest edit' });
  });
  assert.equal(phone.card.snapshot.goal.objective, 'Latest edit');
  await step(async () => {
    delayed.resolve();
    await pending;
  });
  assert.equal(
    phone.card.snapshot.goal.objective,
    'Latest edit',
    'late replies cannot overwrite newer state',
  );
  await step(async () => {
    phone.setOnline(false);
  });
  await step(async () => {
    await desktop.pill.mutate({ type: 'clear' });
  });
  await step(async () => {
    phone.setOnline(true);
  });
  assert.equal(phone.card.snapshot.goal, null);
  assert.equal(phone.card.meta.summary.hasGoal, true, 'host summary still predates the clear');
  assert.equal(phone.card.fallbackSummary, null);
});

test('agent-goal client UI surfaces render cleanly, avoid desktop popover flex:1 collapse, and isolate handoff drafts', async () => {
  const clientCode = await compileBundle('client');
  const zod = pluginRequire('zod');
  const jsxRuntime = pluginRequire('react/jsx-runtime');

  let activeSnapshot = {
    agentId: 'agent_1',
    provider: 'antigravity',
    sessionId: 'sess_1',
    preferredEngine: 'antigravity-native',
    nativeAvailable: true,
    goal: {
      id: 'goal_99',
      objective:
        'Deliver modern Paseo 0.21 Goal GUI supporting Claude Code, Codex, and Antigravity.',
      state: 'blocked',
      engine: 'antigravity-native',
    },
    checklist: [
      { id: 'c1', title: 'Implement multi-provider adapters', status: 'done' },
      { id: 'c2', title: 'Render modern Goal GUI surfaces', status: 'in_progress' },
      { id: 'c3', title: 'Approve staging check', status: 'blocked', detail: 'Needs review' },
    ],
    note: {
      currentStep: 'Render modern Goal GUI surfaces',
      blockerReason: 'Awaiting user confirmation on target daemon',
      requiredUserAction: 'Confirm target host in Paseo',
      updatedAtMs: 1_700_000_000_000,
    },
    timer: {
      accumulatedSeconds: 754,
      liveSeconds: 754,
      turnStartedAtMs: null,
      serverNowMs: 1_700_000_000_000,
      isTicking: false,
    },
    handoff: null,
    footerDismissed: false,
    followUpAfterComplete: false,
    pendingDelivery: false,
  };

  let mutationsDispatched = [];
  let failMutation = false;
  const errors = [];

  let activeSummary = {
    hasGoal: true,
    goalId: 'goal_99',
    objectivePreview: 'Deliver modern Paseo 0.21 Goal GUI',
    state: 'blocked',
    engine: 'antigravity-native',
    currentStep: 'Render modern Goal GUI surfaces',
    blockerReason: 'Awaiting user confirmation on target daemon',
    checklistDone: 1,
    checklistTotal: 3,
    accumulatedSeconds: 754,
    liveSecondsAtWrite: 754,
    isTicking: false,
    footerDismissed: false,
    followUpAfterComplete: false,
    updatedAtMs: 1_700_000_000_000,
  };

  const mkHostElem = (tag) =>
    function MockElem(props) {
      const resolvedStyle =
        typeof props?.style === 'function' ? props.style({ pressed: false }) : props?.style;
      return React.createElement(tag, { ...props, style: resolvedStyle }, props?.children);
    };

  const mockReactNative = {
    View: mkHostElem('View'),
    Text: mkHostElem('Text'),
    Pressable: mkHostElem('Pressable'),
    ActivityIndicator: mkHostElem('ActivityIndicator'),
  };

  const mockClientUi = {
    Icon: mkHostElem('Icon'),
    ProviderIcon: mkHostElem('ProviderIcon'),
    Markdown: ({ children }) => React.createElement('Markdown', null, children),
    Shortcut: mkHostElem('Shortcut'),
    ScrollView: mkHostElem('ScrollView'),
    TextInput: mkHostElem('TextInput'),
    ComposerPill: mkHostElem('ComposerPill'),
    WorkspaceRowBadge: mkHostElem('WorkspaceRowBadge'),
    SettingsSection: mkHostElem('SettingsSection'),
    SettingsCard: mkHostElem('SettingsCard'),
    SettingsRow: mkHostElem('SettingsRow'),
    SettingsSwitch: mkHostElem('SettingsSwitch'),
    SettingsSelect: mkHostElem('SettingsSelect'),
    copyText: async () => {},
    useToast: () => ({ show() {}, error: (message) => errors.push(message) }),
  };

  const mockClient = {
    defineTranslations: (cfg) => ({
      resources: cfg.resources,
      message: (key) => cfg.resources.en[key] ?? key,
    }),
    useTranslation: (defs) => ({
      locale: 'en',
      t: (key, vars) => {
        let str = defs.resources.en[key] ?? key;
        if (vars) {
          for (const [k, v] of Object.entries(vars)) {
            str = str.replaceAll(`{{${k}}}`, String(v));
          }
        }
        return str;
      },
    }),
    useSettings: (def) => ({
      status: 'ready',
      values: def.schema.parse({}),
      revision: 'rev_1',
      saving: false,
      saveError: null,
      save: async () => true,
      reset: async () => true,
      reload: async () => {},
    }),
    useComposers: () => [{ prompt: 'Draft prompt in composer' }],
    useHosts: () => [{ serverId: 'host1', label: 'Local', status: 'online' }],
    useAgent: (_id, selector) =>
      selector({
        id: 'agent_1',
        title: 'Antigravity Session',
        provider: 'antigravity',
        status: 'idle',
        workspaceId: 'ws_1',
        updatedAt: '2026-12-14T12:00:00Z',
        metadata: activeSummary ? { 'agent-goal.summary': activeSummary } : {},
      }),
    useWorkspace: (_id, selector) =>
      selector({
        id: 'ws_1',
        name: 'paseo-plugins',
        title: 'Paseo Plugins',
      }),
    useAgents: () => [
      {
        key: 'blocked:1/3',
        title: '1/3',
        color: null,
        items: [{ kind: 'agent', key: 'host1:agent_1', hostId: 'host1', id: 'agent_1' }],
      },
    ],
    useRpc: (contract) => {
      if (contract.name === 'goal.inspect') {
        return async () => ({ ok: true, snapshot: activeSnapshot });
      }
      if (contract.name === 'goal.workspace_inspect') {
        return async () => ({
          rows: [
            {
              agentId: 'agent_1',
              agentTitle: 'Antigravity Session',
              provider: 'antigravity',
              agentStatus: 'idle',
              summary: activeSummary,
            },
          ],
        });
      }
      return async () => ({ ok: true, snapshot: activeSnapshot });
    },
    useTabState: (_tab, _schema, defaultVal) => [defaultVal, () => {}],
    useWorkspaceLayout: () => ({
      workspaceId: 'ws_1',
      open: () => ({ tabId: 'tab_1', paneId: 'pane_1' }),
    }),
    useActionScope: (name) => {
      assert.match(name, /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/, `valid action scope: ${name}`);
      return { id: `scope_${name}` };
    },
    useActionHandler: (actionId) => {
      assert.match(
        actionId,
        /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/,
        `valid action handler id: ${actionId}`,
      );
    },
  };

  const mockTanstackQuery = {
    useQuery: ({ queryKey }) => {
      if (Array.isArray(queryKey) && queryKey[1] === 'workspace') {
        return {
          data: {
            rows: [
              {
                agentId: 'agent_1',
                agentTitle: 'Antigravity Session',
                provider: 'antigravity',
                agentStatus: 'idle',
                summary: activeSummary,
              },
            ],
          },
          dataUpdatedAt: 1_700_000_000_000,
          isLoading: false,
          isFetching: false,
          refetch: async () => {},
        };
      }
      return {
        data: { ok: true, snapshot: activeSnapshot },
        dataUpdatedAt: 1_700_000_000_000,
        isLoading: false,
        isFetching: false,
        refetch: async () => {},
      };
    },
    useMutation: () => ({
      isPending: false,
      mutateAsync: async (input) => {
        mutationsDispatched.push(input.operation);
        if (failMutation) return { ok: false, fault: 'write_failed' };
        return { ok: true, snapshot: activeSnapshot };
      },
    }),
    useQueryClient: () => ({
      cancelQueries: async () => {},
      invalidateQueries: async () => {},
      setQueryData: () => {},
    }),
  };

  const contributeClient = evalBundle(clientCode, (id) => {
    if (id === 'react') return React;
    if (id === 'react/jsx-runtime') return jsxRuntime;
    if (id === 'react-native') return mockReactNative;
    if (id === 'zod') return zod;
    if (id === '@tanstack/react-query') return mockTanstackQuery;
    if (id === '@getpaseo/plugin') {
      return {
        defineRpc: (def) => def,
        defineSettings: (def) => def,
      };
    }
    if (id === '@getpaseo/plugin/client') return mockClient;
    if (id === '@getpaseo/plugin/client/ui') return mockClientUi;
    throw new Error(`Unexpected client require: ${id}`);
  });

  const registrations = {
    screens: [],
    settings: [],
    agentPanels: [],
    workspacePanels: [],
    composerPills: [],
    chatFooters: [],
    workspaceBadges: [],
    actions: [],
    keybindings: [],
    slashCommands: [],
    commandCenter: [],
  };

  const assertKebabId = (value, label) => {
    assert.match(
      value,
      /^[a-z][a-z0-9-]*$/,
      `Paseo ${label} must be lowercase kebab-case: ${value}`,
    );
  };
  const assertBareId = (value, label) => {
    assert.match(
      value,
      /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/,
      `Paseo ${label} must match requireBareId lowercase pattern: ${value}`,
    );
  };
  const registeredActionIds = new Set();

  const cleanup = contributeClient({
    i18n: { t: (defs, key) => defs.resources.en[key] },
    addScreen: (c) => (assertKebabId(c.id, 'screen id'), registrations.screens.push(c), () => {}),
    addSettingsScreen: (c) => (
      assertKebabId(c.id, 'settings screen id'),
      registrations.settings.push(c),
      () => {}
    ),
    addAgentPanel: (c) => (
      assertKebabId(c.id, 'agent panel id'),
      registrations.agentPanels.push(c),
      () => {}
    ),
    addWorkspacePanel: (c) => (
      assertKebabId(c.id, 'workspace panel id'),
      registrations.workspacePanels.push(c),
      () => {}
    ),
    addComposerPillItem: (c) => (
      assertKebabId(c.id, 'composer pill item id'),
      registrations.composerPills.push(c),
      () => {}
    ),
    addChatFooterItem: (c) => (
      assertKebabId(c.id, 'chat footer item id'),
      registrations.chatFooters.push(c),
      () => {}
    ),
    addWorkspaceRowBadgeItem: (c) => (
      assertKebabId(c.id, 'workspace row badge id'),
      registrations.workspaceBadges.push(c),
      () => {}
    ),
    addAction: (c) => (
      assertBareId(c.id, 'action id'),
      registeredActionIds.add(c.id),
      registrations.actions.push(c),
      () => {}
    ),
    addKeybinding: (c) => {
      assert.ok(
        registeredActionIds.has(c.action),
        `keybinding references registered action ${c.action}`,
      );
      if (c.id !== undefined) assertBareId(c.id, 'keybinding id');
      if (c.when?.scope !== undefined) assertBareId(c.when.scope, 'keybinding scope');
      registrations.keybindings.push(c);
      return () => {};
    },
    addSlashCommand: (c) => (
      assertKebabId(c.name, 'slash command name'),
      registrations.slashCommands.push(c),
      () => {}
    ),
    addCommandCenterItem: (c) => {
      assertKebabId(c.id, 'command center item id');
      if ('action' in c) {
        assert.ok(
          registeredActionIds.has(c.action),
          `command center item references action ${c.action}`,
        );
      }
      registrations.commandCenter.push(c);
      return () => {};
    },
    onNotificationOpen: () => () => {},
  });

  await assert.rejects(
    registrations.slashCommands[0].onSubmit({
      args: 'Unsaved goal',
      agent: { id: 'agent_1' },
      rpc: async () => ({ ok: false, fault: 'write_failed' }),
      workspaceLayout: { open: () => assert.fail('should not proceed on a failed start') },
    }),
    /Could not save goal state/,
  );

  const baseHostProps = {
    theme: mockTheme,
    host: { id: 'host1', label: 'Local' },
    layout: { compact: false, platform: 'web' },
  };

  // 1. Composer Pill + Desktop Popover Layout Collapse Guard
  const PillComp = registrations.composerPills[0].Component;
  let capturedPopoverComp = null;
  let pillTree;
  await act(async () => {
    pillTree = TestRenderer.create(
      React.createElement(PillComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        openScreen() {},
        openPopover(Comp) {
          capturedPopoverComp = Comp;
        },
      }),
    );
  });
  const pillNode = pillTree.root.findByType('ComposerPill');
  assert.equal(pillNode.props.label, '1/3 · 12:34');
  assert.equal(pillNode.props.title, 'Blocked · 1/3 · 12:34');
  pillNode.props.onPress();
  assert.equal(typeof capturedPopoverComp, 'function');

  let popoverTree;
  await act(async () => {
    popoverTree = TestRenderer.create(
      React.createElement(capturedPopoverComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        close() {},
        openScreen() {},
      }),
    );
  });
  const popoverRootJson = popoverTree.toJSON();
  assert.notEqual(
    popoverRootJson.props.style?.flex,
    1,
    'Popover outer View must not use flex:1 (collapses auto-height desktop popovers to 0px)',
  );
  const popoverScroll = popoverTree.root.findByType('ScrollView');
  assert.notEqual(
    popoverScroll.props.style?.flex,
    1,
    'Popover ScrollView must not use flex:1 (flexBasis:0)',
  );
  assert.equal(popoverScroll.props.keyboardShouldPersistTaps, 'handled');

  // 2. Live Chat Footer Strip (Desktop alignment/spacing + Mobile compact two-row layout)
  const FooterComp = registrations.chatFooters[0].Component;
  let footerTree;
  await act(async () => {
    footerTree = TestRenderer.create(
      React.createElement(FooterComp, {
        ...baseHostProps,
        agentId: 'agent_1',
        openScreen() {},
      }),
    );
  });
  const footerRoot = footerTree.toJSON();
  assert.equal(
    footerRoot.props.style?.paddingHorizontal,
    8,
    'Chat footer matches Paseo streamItemWrapper 8px horizontal gutter',
  );
  assert.equal(
    footerRoot.props.style?.paddingTop,
    18,
    'Chat footer provides proper top gap below assistant message',
  );
  const footerJson = JSON.stringify(footerRoot);
  assert.match(footerJson, /Confirm target host in Paseo/);
  assert.match(footerJson, /1\/3 · 12:34/);

  const mobileHostProps = {
    theme: mockTheme,
    host: { id: 'host1', label: 'Local' },
    layout: { compact: true, platform: 'ios' },
  };
  let mobileOpenedScreens = [];
  let mobileFooterTree;
  await act(async () => {
    mobileFooterTree = TestRenderer.create(
      React.createElement(FooterComp, {
        ...mobileHostProps,
        agentId: 'agent_1',
        openScreen(req) {
          mobileOpenedScreens.push(req);
        },
      }),
    );
  });
  const mobileFooterRoot = mobileFooterTree.toJSON();
  assert.equal(mobileFooterRoot.props.style?.paddingHorizontal, 8);
  assert.equal(mobileFooterRoot.props.style?.paddingTop, 14);
  const mobileHeadlineBtn = mobileFooterTree.root
    .findAllByType('Pressable')
    .find((p) => p.props.accessibilityLabel === 'Confirm target host in Paseo');
  assert.ok(mobileHeadlineBtn, 'Mobile chat footer headline is directly tappable');
  mobileHeadlineBtn.props.onPress();
  assert.equal(mobileOpenedScreens.length, 1);
  assert.equal(mobileOpenedScreens[0].screenId, 'goal-detail');

  let mobileSheetScreens = [];
  let mobilePopoverTree;
  await act(async () => {
    mobilePopoverTree = TestRenderer.create(
      React.createElement(capturedPopoverComp, {
        ...mobileHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        close() {},
        openScreen(req) {
          mobileSheetScreens.push(req);
        },
      }),
    );
  });
  assert.ok(
    !JSON.stringify(mobilePopoverTree.toJSON()).includes('"marginHorizontal":-6'),
    'Mobile checklist rows must not use negative horizontal margins',
  );
  const mobileExpandBtn = mobilePopoverTree.root
    .findAllByType('Pressable')
    .find((p) => p.props.accessibilityLabel === 'Open panel');
  assert.ok(mobileExpandBtn);
  mobileExpandBtn.props.onPress();
  assert.equal(mobileSheetScreens.length, 1);
  assert.equal(mobileSheetScreens[0].screenId, 'goal-detail');

  // 3. Agent Goal Inspector Panel
  const InspectorComp = registrations.agentPanels[0].Component;
  let inspectorTree;
  await act(async () => {
    inspectorTree = TestRenderer.create(
      React.createElement(InspectorComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        params: { agentId: 'agent_1' },
        revision: 1,
        tab: {
          id: 'tab_1',
          state: undefined,
          setModified() {},
          setTitle() {},
          setState() {},
        },
        openScreen() {},
      }),
    );
  });
  const inspectorJson = JSON.stringify(inspectorTree.toJSON());
  assert.match(inspectorJson, /Confirm target host in Paseo/);
  assert.match(inspectorJson, /Implement multi-provider adapters/);

  // An open editor keeps its local draft and never targets a replacement goal.
  const popoverButton = (label) =>
    popoverTree.root.findAllByType('Pressable').find((p) => p.props.accessibilityLabel === label);
  const updatePopover = () =>
    popoverTree.update(
      React.createElement(capturedPopoverComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        close() {},
        openScreen() {},
      }),
    );
  await act(async () => popoverButton('Replace').props.onPress());
  await act(async () => popoverTree.root.findByType('TextInput').props.onChangeText('Local draft'));
  activeSnapshot = {
    ...activeSnapshot,
    goal: { ...activeSnapshot.goal, objective: 'New remote objective' },
  };
  await act(async () => updatePopover());
  assert.equal(popoverTree.root.findByType('TextInput').props.value, 'Local draft');
  assert.equal(popoverButton('Replace').props.disabled, true);
  assert.match(JSON.stringify(popoverTree.toJSON()), /Goal changed elsewhere/);
  await act(async () => popoverButton('Cancel').props.onPress());
  await act(async () => popoverButton('Clear goal').props.onPress());
  assert.ok(popoverButton('Clear'));
  activeSnapshot = { ...activeSnapshot, goal: { ...activeSnapshot.goal, id: 'other' } };
  await act(async () => updatePopover());
  assert.equal(popoverButton('Clear'), undefined, 'confirmation cannot transfer to the new goal');
  await act(async () => popoverButton('Replace').props.onPress());
  activeSnapshot = { ...activeSnapshot, goal: null };
  await act(async () => updatePopover());
  assert.equal(popoverButton('Replace').props.disabled, true);
  await act(async () => popoverButton('Cancel').props.onPress());
  assert.equal(popoverTree.root.findByType('TextInput').props.value, '');
  assert.ok(popoverButton('Start'));

  // 4. Handoff Draft Isolation Regression Check (switching to "New goal" and canceling preserves handoff draft)
  activeSummary = null;
  activeSnapshot = {
    ...activeSnapshot,
    goal: null,
    checklist: [],
    note: null,
    handoff: {
      fromProvider: 'claude',
      fromEngine: 'claude-native',
      fromSessionId: 'claude_sess_1',
      objective: 'Carry over this critical objective intact',
      state: 'paused',
      accumulatedSeconds: 420,
      checklist: [],
      canPreserveStoppedCodexState: false,
    },
  };

  let handoffTree;
  await act(async () => {
    handoffTree = TestRenderer.create(
      React.createElement(capturedPopoverComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        close() {},
        openScreen() {},
      }),
    );
  });
  assert.equal(
    handoffTree.root.findByType('TextInput').props.value,
    'Carry over this critical objective intact',
  );

  // Tap "New goal" -> switches to blank start editor -> tap "Cancel" -> returns to intact handoff draft!
  const newGoalBtn = handoffTree.root
    .findAllByType('Pressable')
    .find((p) => p.props.accessibilityLabel === 'New goal');
  assert.ok(newGoalBtn);
  await act(async () => {
    newGoalBtn.props.onPress();
  });
  assert.equal(handoffTree.root.findByType('TextInput').props.value, '');

  const cancelBtn = handoffTree.root
    .findAllByType('Pressable')
    .find((p) => p.props.accessibilityLabel === 'Cancel');
  assert.ok(cancelBtn);
  await act(async () => {
    cancelBtn.props.onPress();
  });
  assert.equal(
    handoffTree.root.findByType('TextInput').props.value,
    'Carry over this critical objective intact',
  );

  // 5. Workspace Goals Overview Panel & Sidebar Row Badge & Settings
  activeSummary = {
    hasGoal: true,
    goalId: 'goal_99',
    objectivePreview: 'Deliver modern Paseo 0.21 Goal GUI',
    state: 'blocked',
    engine: 'antigravity-native',
    currentStep: 'Render modern Goal GUI surfaces',
    blockerReason: 'Awaiting user confirmation on target daemon',
    checklistDone: 1,
    checklistTotal: 3,
    accumulatedSeconds: 754,
    liveSecondsAtWrite: 754,
    isTicking: false,
    updatedAtMs: 1_700_000_000_000,
  };

  const WorkspacePanelComp = registrations.workspacePanels[0].Component;
  let wsTree;
  await act(async () => {
    wsTree = TestRenderer.create(
      React.createElement(WorkspacePanelComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        params: {},
        revision: 1,
        tab: {
          id: 'tab_2',
          state: undefined,
          setModified() {},
          setTitle() {},
          setState() {},
        },
        openScreen() {},
      }),
    );
  });
  assert.match(JSON.stringify(wsTree.toJSON()), /Antigravity Session/);

  const BadgeComp = registrations.workspaceBadges[0].Component;
  let badgeTree;
  await act(async () => {
    badgeTree = TestRenderer.create(
      React.createElement(BadgeComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
      }),
    );
  });
  const badgeNode = badgeTree.root.findByType('WorkspaceRowBadge');
  assert.equal(badgeNode.props.tone, 'danger');
  assert.equal(badgeNode.props.label, 'Blocked');

  const SettingsComp = registrations.settings[0].Component;
  let settingsTree;
  await act(async () => {
    settingsTree = TestRenderer.create(React.createElement(SettingsComp, baseHostProps));
  });
  assert.ok(JSON.stringify(settingsTree.toJSON()).includes('Interface surfaces'));

  // 6. React Error #310 Hook-Order Regression & Completed Goal Dismiss / Follow-Up UX
  // Mount Footer & Pill with null goal, then re-render through active -> complete -> dismissed -> followUp!
  activeSummary = null;
  activeSnapshot = {
    ...activeSnapshot,
    goal: null,
    checklist: [],
    note: null,
    handoff: null,
    footerDismissed: false,
    followUpAfterComplete: false,
  };

  let lifecycleFooterTree;
  let lifecyclePillTree;
  await act(async () => {
    lifecycleFooterTree = TestRenderer.create(
      React.createElement(FooterComp, {
        ...baseHostProps,
        agentId: 'agent_1',
        openScreen() {},
      }),
    );
    lifecyclePillTree = TestRenderer.create(
      React.createElement(PillComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        openScreen() {},
        openPopover() {},
      }),
    );
  });
  assert.equal(lifecycleFooterTree.toJSON(), null, 'Footer renders null when no goal exists');
  assert.equal(lifecyclePillTree.root.findByType('ComposerPill').props.label, 'Goal');

  // Transition null -> active -> complete on the SAME mounted React component instance (catches React #310!)
  activeSnapshot = {
    ...activeSnapshot,
    goal: {
      id: 'goal_complete_1',
      objective: 'Ship 5 synth preset packs',
      state: 'complete',
      engine: 'antigravity-native',
    },
    checklist: [
      { id: 'c1', title: 'Sub & Bass', status: 'done' },
      { id: 'c2', title: '70 Presets', status: 'done' },
    ],
    note: {
      currentStep: 'Stale active step that must not appear without isCompletionSummary',
      updatedAtMs: 1_700_000_000_000,
    },
    footerDismissed: false,
    followUpAfterComplete: false,
  };
  await act(async () => {
    lifecycleFooterTree.update(
      React.createElement(FooterComp, {
        ...baseHostProps,
        agentId: 'agent_1',
        openScreen() {},
      }),
    );
    lifecyclePillTree.update(
      React.createElement(PillComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        openScreen() {},
        openPopover() {},
      }),
    );
  });
  const completedFooterJson = JSON.stringify(lifecycleFooterTree.toJSON());
  assert.match(completedFooterJson, /Complete · Ship 5 synth preset packs/);
  assert.doesNotMatch(completedFooterJson, /Stale active step/);
  assert.equal(lifecyclePillTree.root.findByType('ComposerPill').props.label, 'Done · 2/2 · 12:34');

  // Click [X] Dismiss button on completed footer bar -> hides immediately & dispatches dismiss_footer!
  mutationsDispatched = [];
  const findDismiss = () =>
    lifecycleFooterTree.root
      .findAllByType('Pressable')
      .find((p) => p.props.accessibilityLabel === 'Dismiss');
  assert.ok(findDismiss(), 'Completed footer bar renders a Dismiss [X] button');
  failMutation = true;
  await act(async () => {
    await findDismiss().props.onPress();
  });
  assert.ok(findDismiss(), 'failed dismissal restores the card');
  assert.deepEqual(errors, ['Could not save goal state.']);
  failMutation = false;
  mutationsDispatched = [];
  await act(async () => {
    await findDismiss().props.onPress();
  });
  assert.equal(
    lifecycleFooterTree.toJSON(),
    null,
    'Completed footer hides immediately on Dismiss click',
  );
  assert.equal(mutationsDispatched.length, 1);
  assert.equal(mutationsDispatched[0].type, 'dismiss_footer');

  // The same managed goal ID can enter another active/completed cycle.
  for (const state of ['active', 'complete']) {
    activeSnapshot = { ...activeSnapshot, goal: { ...activeSnapshot.goal, state } };
    await act(async () => {
      lifecycleFooterTree.update(
        React.createElement(FooterComp, {
          ...baseHostProps,
          agentId: 'agent_1',
          openScreen() {},
        }),
      );
    });
  }
  assert.ok(findDismiss(), 'a previous optimistic dismissal cannot hide a new completion');

  // Follow-up conversation state: Pill collapses quietly to 'Done' & Workbench offers 'New goal' + 1-click Clear
  activeSnapshot = {
    ...activeSnapshot,
    footerDismissed: true,
    followUpAfterComplete: true,
  };
  await act(async () => {
    lifecyclePillTree.update(
      React.createElement(PillComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        openScreen() {},
        openPopover() {},
      }),
    );
  });
  assert.equal(lifecyclePillTree.root.findByType('ComposerPill').props.label, 'Done');

  let completedWorkbenchTree;
  await act(async () => {
    completedWorkbenchTree = TestRenderer.create(
      React.createElement(capturedPopoverComp, {
        ...baseHostProps,
        workspaceId: 'ws_1',
        agentId: 'agent_1',
        close() {},
        openScreen() {},
      }),
    );
  });
  const completedWorkbenchJson = JSON.stringify(completedWorkbenchTree.toJSON());
  assert.match(completedWorkbenchJson, /Earlier goal/);
  assert.doesNotMatch(completedWorkbenchJson, /Stale active step/);

  const completedNewGoalBtn = completedWorkbenchTree.root
    .findAllByType('Pressable')
    .find((p) => p.props.accessibilityLabel === 'New goal');
  assert.ok(completedNewGoalBtn, 'Completed workbench offers 1-click New goal action');

  mutationsDispatched = [];
  const completedClearBtn = completedWorkbenchTree.root
    .findAllByType('Pressable')
    .find((p) => p.props.accessibilityLabel === 'Clear goal');
  assert.ok(completedClearBtn);
  await act(async () => {
    completedClearBtn.props.onPress();
  });
  assert.equal(mutationsDispatched.length, 1);
  assert.equal(mutationsDispatched[0].type, 'clear');

  cleanup();
});
