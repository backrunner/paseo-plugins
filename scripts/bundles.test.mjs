import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { evaluate, bundle, pluginRequire } from './bundles.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

test('the host accepts newer releases for all three plugins and retains the supported floors', () => {
  const { assertPluginCompatibility } = pluginRequire('@getpaseo/protocol/plugin-requirements');
  for (const name of ['media-preview', 'session-reference']) {
    const { id, requirements } = pluginRequire(`../${name}/paseo-plugin.json`);
    for (const runtime of ['daemon', 'app']) {
      const check = (version) => assertPluginCompatibility({ id, requirements, runtime, version });
      for (const version of ['0.16.2', '0.17.4', '0.18.0', '0.18.2', '0.18.99', '0.19.0', '1.0.0'])
        assert.doesNotThrow(() => check(version));
      for (const version of ['0.16.1', '0.17.0', '0.17.3'])
        assert.throws(() => check(version), /requires Paseo/);
    }
  }
  const evo = pluginRequire('../subscription-evo/paseo-plugin.json');
  for (const runtime of ['daemon', 'app']) {
    const check = (version) =>
      assertPluginCompatibility({ id: evo.id, requirements: evo.requirements, runtime, version });
    for (const version of ['0.21.1', '0.22.0', '1.0.0']) assert.doesNotThrow(() => check(version));
    for (const version of ['0.16.2', '0.18.2', '0.21.0'])
      assert.throws(() => check(version), /requires Paseo/);
  }
});

test('server bundle starts discovery without an RPC and stays inert until verified', async () => {
  let attempts = 0;
  const contribute = await evaluate('server', (name) => {
    if (name !== 'node:fs/promises') return pluginRequire(name);
    return {
      ...pluginRequire(name),
      // Never inspect the developer's real daemon in this offline bundle test.
      async realpath() {
        attempts++;
        throw new Error('Daemon not ready');
      },
    };
  });
  const handlers = new Map(),
    hooks = new Map();
  let subscribed = false;
  const settings = { status: 'ready', revision: '0', values: { home: '', serverId: '' } };
  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => settings,
      subscribe: () => {
        subscribed = true;
        return () => {
          subscribed = false;
        };
      },
    }),
    handle: (contract, handler) => {
      handlers.set(contract.name, { contract, handler });
    },
    addHook: (name, handler) => {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);
  const read = handlers.get('queue.view');
  const view = await read.handler({ agentId: 'simulation' });
  assert.equal(view.connected, false);
  assert.equal(view.connectionStatus, 'connecting');
  assert.equal(view.state.jobs.length, 0);
  assert.ok(read.contract.output.safeParse(view).success);
  await assert.rejects(handlers.get('queue.add').handler({}), /Connect/);
  assert.equal(hooks.has('agent.open.before'), false);
  for (const handler of hooks.values()) {
    await handler({
      agent: { id: 'existing-running-session' },
      turnId: 'current-turn',
      outcome: { kind: 'failed', error: { message: 'usage limit reached' } },
    });
  }
  const afterEvents = await read.handler({ agentId: 'existing-running-session' });
  assert.equal(afterEvents.state.jobs.length, 0);
  assert.equal(Object.keys(afterEvents.state.policies).length, 0);
  await cleanup();
  assert.equal(subscribed, false);
  assert.equal(hooks.size, 0);
});

async function clientFixture({
  compact = false,
  dark = false,
  connected = true,
  connectionStatus,
  viewFailure = false,
  hostStatus = 'online',
  surface = 'schedule',
  locale = 'en',
  provider = 'codex',
  conversations = [{ id: 'a', workspaceId: 'w', provider }],
  composer,
  newWorkspace,
  projects: initialProjects,
  launches: initialLaunches,
  agents: initialAgents,
  usageResponse,
} = {}) {
  const translationSdk = pluginRequire('@getpaseo/plugin/client');
  const { PluginTranslationRuntime, PluginTranslationProvider } = pluginRequire(
    '@getpaseo/plugin/client/host',
  );
  const localeListeners = new Set();
  const translations = new PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe: (fn) => {
      localeListeners.add(fn);
      return () => localeListeners.delete(fn);
    },
  });
  const query = pluginRequire('@tanstack/react-query');
  const queryClient = new query.QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  let panel,
    observer,
    countFailure = false,
    currentHostStatus = hostStatus,
    currentConnectionStatus = connectionStatus,
    currentViewFailure = viewFailure;
  let openedPanels = 0;
  const panels = new Map(),
    screens = new Map(),
    composerItems = new Map(),
    newWorkspaceItems = new Map(),
    settingsScreens = new Map(),
    sidebarFooterItems = new Map(),
    workspaceRowBadges = new Map(),
    notificationOpenHandlers = [],
    openedSettings = [];
  let openedScreen;
  let rejected = null;
  const slash = new Map(),
    pills = [],
    commands = [];
  let fail = false,
    request;
  const mutations = [],
    usageRequests = [],
    copied = [],
    launchRequests = [],
    policyRequests = [],
    toasts = [];
  const launches = structuredClone(initialLaunches ?? []);
  const agents = structuredClone(
    initialAgents ?? [{ id: 'a', workspaceId: 'workspace', background: false }],
  );
  const theme = {
    colors: {
      foreground: dark ? '#ededed' : '#111111',
      foregroundMuted: dark ? '#999999' : '#666666',
      surface0: dark ? '#111111' : '#ffffff',
      surface1: dark ? '#181818' : '#f9f9f9',
      surface2: dark ? '#242424' : '#eeeeee',
      border: dark ? '#333333' : '#dddddd',
      statusSuccess: '#16a34a',
      statusWarning: '#d97706',
      statusDanger: '#b93434',
      accent: '#6252cf',
      accentForeground: '#ffffff',
    },
  };
  const state = { version: 1, revision: 0, jobs: [], policies: {}, events: [] };
  const rpc = async (contract, input) => {
    if (contract.name.startsWith('usage.')) usageRequests.push({ name: contract.name, input });
    if (contract.name === 'launch.list') {
      if (currentViewFailure) throw new Error('Host disconnected');
      return {
        launches: launches.map(({ text, ...summary }) => structuredClone(summary)),
        connected,
        ...(currentConnectionStatus ? { connectionStatus: currentConnectionStatus } : {}),
        error: null,
        now: Date.now(),
      };
    }
    if (contract.name === 'launch.read')
      return structuredClone(launches.find((launch) => launch.id === input.id));
    if (contract.name === 'launch.counts') {
      const counts = {};
      for (const launch of launches) {
        if (['started', 'canceled'].includes(launch.status)) continue;
        const group = (counts[launch.workspaceId] ??= { count: 0, needsReview: false });
        group.count++;
        group.needsReview ||=
          Boolean(launch.problem) || ['unknown', 'paused'].includes(launch.status);
      }
      return counts;
    }
    if (contract.name === 'launch.submit') {
      launchRequests.push(input);
      if (fail) throw new Error('Simulated disconnect');
      return { id: 'launch-1' };
    }
    if (contract.name === 'launch.edit') {
      mutations.push(input);
      const item = launches.find((l) => l.id === input.id);
      if (!item || item.revision !== input.revision)
        throw new Error('The scheduled conversation changed');
      if (['archive', 'unarchive', 'delete'].includes(input.action)) {
        if (!['started', 'canceled'].includes(item.status))
          throw new Error(
            'Only completed or withdrawn scheduled conversations can be archived or deleted',
          );
        if (input.action === 'delete') {
          const idx = launches.indexOf(item);
          if (idx >= 0) launches.splice(idx, 1);
          return { launch: structuredClone(item), deleted: true };
        }
        item.archivedAt = input.action === 'archive' ? Date.now() : null;
        item.revision++;
        return { launch: structuredClone(item) };
      }
      if (!['scheduled', 'unknown'].includes(item.status))
        throw new Error('The scheduled conversation changed');
      if (input.action === 'cancel') {
        item.status = 'canceled';
      } else if (input.action === 'retry' && item.status === 'unknown') {
        item.status = 'scheduled';
        item.problem = null;
      } else if (input.action === 'update') {
        item.text = input.details.text;
        item.preview = input.details.text;
        item.at = input.details.at;
      } else throw new Error(`Unexpected launch action: ${input.action}`);
      item.revision++;
      return { launch: structuredClone(item) };
    }
    if (contract.name === 'launch.history') {
      mutations.push(input);
      const revisions = new Map(input.targets.map(({ id, revision }) => [id, revision]));
      let affected = 0;
      if (input.action === 'delete') {
        for (let i = launches.length - 1; i >= 0; i--) {
          if (
            revisions.get(launches[i].id) === launches[i].revision &&
            ['started', 'canceled'].includes(launches[i].status)
          ) {
            launches.splice(i, 1);
            affected++;
          }
        }
      } else {
        for (const item of launches) {
          if (
            revisions.get(item.id) === item.revision &&
            ['started', 'canceled'].includes(item.status) &&
            !item.archivedAt
          ) {
            item.archivedAt = Date.now();
            item.revision++;
            affected++;
          }
        }
      }
      return { affected };
    }
    if (contract.name === 'policy.save') {
      policyRequests.push(structuredClone(input));
      if (fail === true) throw new Error('Simulated disconnect');
      state.policies[input.agentId] = structuredClone(input.values);
      state.revision++;
      return { ok: true };
    }
    if (contract.name === 'usage.summary') {
      return {
        connected,
        todayTokens: 120_000,
        todayCostUsd: 1.42,
        maxQuotaUsedPct: 24,
        lastUpdatedAt: Date.now(),
      };
    }
    if (contract.name === 'usage.dashboard') {
      if (currentViewFailure) throw new Error('Usage unavailable');
      if (usageResponse) return usageResponse(input);
      return {
        connected,
        period: input.period ?? 'day',
        offset: input.offset ?? 0,
        rangeLabel: '2026-12-15',
        rangeStartMs: Date.now() - 86_400_000,
        rangeEndMs: Date.now(),
        summary: {
          uncachedInputTokens: 20_000,
          cachedInputTokens: 90_000,
          outputTokens: 10_000,
          totalTokens: 120_000,
          costUsd: 1.42,
          reportedCostUsd: 0.9,
          cacheHitRate: 0.818,
          turns: 4,
          activeModels: 2,
          activeProviders: 2,
        },
        series: [
          {
            key: '2026-12-15T10',
            label: '10:00',
            uncachedInputTokens: 20_000,
            cachedInputTokens: 90_000,
            outputTokens: 10_000,
            totalTokens: 120_000,
            costUsd: 1.42,
            turns: 4,
            byProvider: {
              claude: { tokens: 80_000, costUsd: 0.9 },
              codex: { tokens: 40_000, costUsd: 0.52 },
            },
          },
        ],
        byProvider: [
          {
            provider: 'claude',
            uncachedInputTokens: 5_000,
            cachedInputTokens: 70_000,
            outputTokens: 5_000,
            totalTokens: 80_000,
            costUsd: 0.9,
            reportedCostUsd: 0.9,
            cacheHitRate: 0.93,
            turns: 2,
            sharePct: 63.4,
          },
        ],
        byModel: [
          {
            provider: 'claude',
            model: 'claude-opus-5-5',
            uncachedInputTokens: 5_000,
            cachedInputTokens: 70_000,
            outputTokens: 5_000,
            totalTokens: 80_000,
            costUsd: 0.9,
            reportedCostUsd: 0.9,
            cacheHitRate: 0.93,
            turns: 2,
            sharePct: 63.4,
          },
        ],
        quotas: [
          {
            windowKey: 'claude:acct::five_hour',
            reportId: 'claude:acct',
            sourceId: 'claude',
            sourceLabel: 'Claude',
            accountLabel: null,
            planLabel: 'Max 5x',
            windowId: 'five_hour',
            windowLabel: 'Session',
            shortLabel: '5h',
            durationSeconds: 18_000,
            usedPct: 24,
            remainingPct: 76,
            resetsAt: new Date(Date.now() + 7_200_000).toISOString(),
            fetchedAt: Date.now(),
            estimatedBudgetUsd: 60,
            estimatedRemainingUsd: 45.6,
            confidence: 'medium',
            sampleCount: 4,
            rejectedExternalCount: 0,
            lastCalibratedAt: Date.now(),
            windowStartMs: Date.now() - 10_800_000,
            windowLocalCostUsd: 14.4,
            windowLocalTokens: 500_000,
            burnRateUsdPerHour: 4.8,
            burnRatePctPerHour: 8,
            etaToLimitMs: 34_200_000,
            projectedPctAtReset: 40,
            externalDriftDetected: false,
            modelShares: [
              {
                provider: 'claude',
                model: 'claude-opus-5-5',
                tokens: 500_000,
                costUsd: 14.4,
                estimatedQuotaPct: 24,
              },
            ],
          },
        ],
        availableProviders: ['claude', 'codex'],
        availableModels: ['claude-opus-5-5', 'gpt-6.3-astra'],
        pricingOverrides: [],
        lastUpdatedAt: Date.now(),
        trackingSinceMs: Date.now() - 86_400_000,
      };
    }
    if (contract.name === 'usage.verification') return { enabled: input.enabled };
    if (contract.name === 'usage.pricing.save') {
      if (fail) throw new Error('Write failed');
      return { ok: true, rules: input.rules };
    }
    if (contract.name === 'usage.manage') {
      return { ok: true, exportedJson: '{}' };
    }
    if (contract.name === 'queue.counts') {
      if (countFailure) throw new Error('Host unavailable');
      const counts = {};
      for (const job of state.jobs)
        if (['queued', 'dispatching', 'unknown'].includes(job.status))
          counts[job.agentId] = (counts[job.agentId] ?? 0) + 1;
      return counts;
    }
    if (contract.name === 'queue.view') {
      if (currentViewFailure) throw new Error('Host disconnected');
      return {
        state: structuredClone({
          ...state,
          jobs: state.jobs.filter((j) => j.agentId === input.agentId),
        }),
        connected,
        ...(currentConnectionStatus ? { connectionStatus: currentConnectionStatus } : {}),
        error: null,
        home: '/fixture',
        now: Date.now(),
      };
    }
    if (contract.name === 'queue.add' || contract.name === 'queue.submit') {
      request = input;
      if (rejected) return { rejected };
      if (fail === true) throw new Error('Simulated disconnect');
      let job = state.jobs.find((j) => j.requestId === input.requestId);
      if (!job) {
        job = {
          ...input,
          id: `job-${state.jobs.length}`,
          source: 'user',
          status: 'queued',
          revision: 0,
          wait: 'queued',
          dueAt: null,
        };
        state.jobs.push(job);
      }
      if (fail === 'after-write') throw new Error('Simulated lost acknowledgement');
      return { id: job.id };
    }
    if (contract.name === 'queue.edit' || contract.name === 'queue.revise') {
      mutations.push(input);
      if (fail === true) throw new Error('Simulated disconnect');
      const job = state.jobs.find((j) => j.id === input.id && j.agentId === input.agentId);
      if (!job || job.revision !== input.revision || job.status !== 'queued')
        throw new Error('Queue changed');
      if (input.action === 'withdraw') {
        job.status = 'canceled';
        job.wait = 'withdrawn';
      } else if (input.action === 'edit') {
        Object.assign(job, {
          text: input.text,
          trigger: input.trigger,
          lastEdit: { id: input.requestId, signature: 'fixture' },
        });
      } else throw new Error(`Unexpected action: ${input.action}`);
      job.revision++;
      if (fail === 'after-write') throw new Error('Simulated lost acknowledgement');
      return { ok: true, job: structuredClone(job) };
    }
    throw new Error(`Unexpected mock RPC: ${contract.name}`);
  };
  const paseo = {
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: 'workspace',
            name: 'Development',
            projectDisplayName: 'Fixture',
            workspaceDirectory: '/fixture',
          },
        ],
        pageInfo: { nextCursor: null },
      }),
    },
    ...(initialProjects
      ? {
          projects: {
            list: async () => ({
              requestId: 'projects',
              projects: initialProjects,
            }),
          },
        }
      : {}),
    agents: {
      ref: () => ({ address: { serverId: 'simulation' } }),
      list: async () => ({
        subscription: {
          subscribe: (value) => {
            observer = value;
            value.snapshot({ entries: conversations.map((agent) => ({ agent })) });
          },
        },
      }),
    },
  };
  const text = (value) => (typeof value === 'string' ? value : 'Evo queue');
  const sdk = {
    defineTranslations: translationSdk.defineTranslations,
    useTranslation: translationSdk.useTranslation,
    useAgent: (_id, select) => select({ provider }),
    useAgents: ({ where } = {}) => agents.filter((a) => !where || where(a)),
    useHosts: () => [{ serverId: 'h', label: 'Host', status: currentHostStatus }],
    useComposer: () => composer,
    useNewWorkspace: () => newWorkspace,
    useComposers: () => (composer ? [composer] : []),
    usePaseo: () => paseo,
    useRpc: (contract) => React.useCallback((input) => rpc(contract, input), [contract]),
    useSettings: () => ({
      status: 'ready',
      values: { home: '', serverId: '' },
      revision: '0',
      save: async () => true,
    }),
  };
  const primitive = (name) =>
    function Mock(props) {
      return React.createElement(name, props, props.children);
    };
  const native = Object.fromEntries(
    ['View', 'Text', 'Pressable'].map((name) => [name, primitive(name)]),
  );
  const ui = Object.fromEntries(
    [
      'ScrollView',
      'TextInput',
      'SettingsSection',
      'SettingsCard',
      'SettingsRow',
      'SettingsSwitch',
      'SettingsInput',
      'SettingsSelect',
      'SettingsAction',
      'ExternalLink',
      'SidebarRow',
      'WorkspaceRowBadge',
      'Icon',
      'ProviderIcon',
      'Action',
    ].map((name) => [name, primitive(name)]),
  );
  // The host exports a forwardRef component, which is an object at runtime.
  ui.ScrollView = React.forwardRef((props, ref) =>
    React.createElement('ScrollView', { ...props, ref }, props.children),
  );
  ui.SettingsSection = (props) =>
    React.createElement('SettingsSection', props, props.trailing, props.children);
  ui.Modal = Object.assign(
    function MockModal(props) {
      return props.visible === false ? null : React.createElement('Modal', props, props.children);
    },
    { Content: primitive('ModalContent') },
  );
  ui.useToast = () => ({
    show(msg) {
      toasts.push({ kind: 'show', msg });
    },
    error(msg) {
      toasts.push({ kind: 'error', msg });
    },
  });
  ui.copyText = async (value) => {
    copied.push(value);
  };
  ui.FlatList = ({
    ListHeaderComponent,
    ListEmptyComponent,
    data = [],
    renderItem,
    keyExtractor,
  }) =>
    React.createElement(
      'FlatList',
      null,
      ListHeaderComponent,
      data.length ? null : ListEmptyComponent,
      renderItem
        ? data.map((item, index) =>
            React.createElement(
              React.Fragment,
              { key: keyExtractor ? keyExtractor(item, index) : String(index) },
              renderItem({ item, index }),
            ),
          )
        : null,
    );
  const contribute = await evaluate('client', (name) =>
    name === '@getpaseo/plugin/client'
      ? sdk
      : name === '@getpaseo/plugin/client/ui'
        ? ui
        : name === 'react-native'
          ? native
          : pluginRequire(name),
  );
  const cleanup = contribute({
    paseo,
    rpc,
    addAgentPanel: (contribution) => {
      panels.set(contribution.id, contribution.Component);
      if (contribution.id === 'queue') panel = contribution.Component;
    },
    addSettingsScreen: (value) => settingsScreens.set(value.id, value.Component),
    addScreen: (value) => {
      screens.set(value.id, value.Component);
      return () => screens.delete(value.id);
    },
    addComposerItem: (value) => {
      composerItems.set(value.id, value.Component);
      return () => composerItems.delete(value.id);
    },
    addNewWorkspaceItem: (value) => {
      newWorkspaceItems.set(value.id, value.Component);
      return () => newWorkspaceItems.delete(value.id);
    },
    addSidebarFooterItem: (value) => {
      sidebarFooterItems.set(value.id, value.Component);
      return () => sidebarFooterItems.delete(value.id);
    },
    addWorkspaceRowBadgeItem: (value) => {
      workspaceRowBadges.set(value.id, value.Component);
      return () => workspaceRowBadges.delete(value.id);
    },
    onNotificationOpen: (handler) => {
      notificationOpenHandlers.push(handler);
      return () => {};
    },
    addCommandCenterItem: (value) => {
      commands.push(value);
      return () => {};
    },
    addSlashCommand: (value) => slash.set(value.name, value),
    addComposerPill: (value) => {
      pills.push(value);
      return {
        remove() {
          value.removed = true;
        },
        update(patch) {
          Object.assign(value.button, patch);
        },
      };
    },
    openPanel() {
      openedPanels++;
    },
    openSettings: (id) => openedSettings.push(id),
    openScreen: (value) => {
      openedScreen = value;
    },
  });
  await Promise.resolve();
  let renderer;
  let mountedTarget = surface;
  const tree = (target, agentId) => {
    if (target === 'new-workspace-composer') {
      const ComposerComponent = composerItems.get('schedule-launch');
      const ContextComponent = newWorkspaceItems.get('schedule-launch-context');
      const commonProps = {
        theme,
        layout: { compact, platform: 'web' },
        host: { id: 'h' },
      };
      return React.createElement(
        query.QueryClientProvider,
        { client: queryClient },
        React.createElement(
          PluginTranslationProvider,
          { runtime: translations },
          React.createElement(
            React.Fragment,
            null,
            ContextComponent ? React.createElement(ContextComponent, commonProps) : null,
            React.createElement(ComposerComponent, commonProps),
          ),
        ),
      );
    }
    const Component =
      target === 'launch-composer'
        ? composerItems.get('schedule-launch')
        : target === 'launch-screen'
          ? screens.get('launches')
          : target === 'usage-screen'
            ? screens.get('usage')
            : target === 'sidebar-footer'
              ? sidebarFooterItems.get('launches')
              : target === 'usage-footer'
                ? sidebarFooterItems.get('usage')
                : target === 'workspace-badge'
                  ? workspaceRowBadges.get('workspace-badge')
                  : target === 'settings' || target === 'pricing'
                    ? settingsScreens.get(target === 'settings' ? 'automation' : 'pricing')
                    : target === 'panel'
                      ? panel
                      : pills.find((p) => p.id === target).button.behavior.Content;
    return React.createElement(
      query.QueryClientProvider,
      { client: queryClient },
      React.createElement(
        PluginTranslationProvider,
        { runtime: translations },
        React.createElement(Component, {
          theme,
          layout: { compact, platform: 'web' },
          host: { id: target === 'launch-screen' ? agentId : 'h' },
          context: 'agent',
          workspaceId: 'workspace',
          agentId,
          params: target === 'launch-screen' ? (openedScreen?.params ?? {}) : { agentId },
          currentScreen: openedScreen ?? null,
          openScreen: (value) => {
            openedScreen = value;
          },
          close() {},
        }),
      ),
    );
  };
  const mount = async (target = surface, agentId = 'a') => {
    mountedTarget = target;
    await act(async () => {
      renderer = Renderer.create(tree(target, agentId));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };
  await mount();
  return {
    get renderer() {
      return renderer;
    },
    setViewFailure(value) {
      currentViewFailure = value;
    },
    setConnectionStatus(value) {
      currentConnectionStatus = value;
    },
    setHostStatus(value) {
      currentHostStatus = value;
    },
    theme,
    state,
    settingsScreens,
    openedSettings,
    invokeSlash: async (name, args = '') => {
      await act(async () => {
        await slash.get(name).onSubmit({
          args,
          agent: { id: 'a' },
          paseo,
          rpc,
          openPanel: () => openedPanels++,
          openSettings: (id) => openedSettings.push(id),
        });
      });
    },
    setRejected: (value) => {
      rejected = value;
    },
    retarget: async (agentId) => {
      await act(async () => renderer.update(tree(mountedTarget, agentId)));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    },
    openCount: () => openedPanels,
    reopen: async (target = surface, agentId = 'a') => {
      await act(async () => renderer.unmount());
      await mount(target, agentId);
    },
    refresh: async (failCounts = false) => {
      countFailure = failCounts;
      await act(async () => {
        observer.snapshot({ entries: conversations.map((agent) => ({ agent })) });
        await queryClient.invalidateQueries({ queryKey: ['evo-queue'] });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    },
    refreshLaunches: async () => {
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ['evo-launches'] });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
    slash,
    pills,
    commands,
    launchRequests,
    usageRequests,
    policyRequests,
    launches,
    agents,
    toasts,
    notificationOpenHandlers,
    sidebarFooterItems,
    workspaceRowBadges,
    openedScreen: () => openedScreen,
    setFail: (v) => {
      fail = v;
    },
    request: () => request,
    mutations,
    copied,
    resolveText: translations.resolve,
    setLocale: async (value) => {
      await act(async () => {
        locale = value;
        localeListeners.forEach((fn) => fn());
      });
    },
    press: async (label) => {
      const button = renderer.root
        .findAllByType('Pressable')
        .find((n) => n.props.accessibilityLabel === label);
      assert.ok(button, label);
      await act(async () => {
        await button.props.onPress();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    },
    dispose: async () => {
      await act(async () => renderer.unmount());
      cleanup();
      queryClient.clear();
      translations.dispose();
    },
  };
}

test('the native draft opens a same-host review and retries the same scheduled start', async () => {
  const composer = {
    context: 'draft',
    prompt: 'Create a new conversation later',
    attachments: [{ sourceId: 'fixture', item: { id: 'text-only-excludes-this' } }],
    agent: {
      provider: 'codex',
      model: 'example',
      mode: 'review',
      thinking: 'high',
      options: { fast: false },
    },
  };
  const f = await clientFixture({
    surface: 'launch-composer',
    composer,
    compact: true,
    dark: true,
  });
  try {
    await act(async () => f.renderer.root.findByType('Action').props.onPress());
    const route = f.openedScreen();
    assert.deepEqual(Object.keys(route.params).sort(), ['draft', 'hostId']);
    assert.equal(f.launchRequests.length, 0);
    await f.reopen('launch-screen', 'other-host');
    assert.equal(f.renderer.root.findAllByType('SettingsSelect').length, 0);
    await f.reopen('launch-screen', 'h');
    const picker = f.renderer.root.findByType('SettingsSelect');
    assert.equal(picker.props.value, '');
    await act(async () => picker.props.onValueChange('workspace'));
    f.setFail(true);
    await f.press('Confirm schedule');
    assert.equal(f.launchRequests.length, 1);
    assert.equal(f.renderer.root.findByType('SettingsSelect').props.disabled, true);
    f.setFail(false);
    await f.press('Retry save');
    assert.deepEqual(f.launchRequests[0], f.launchRequests[1]);
    const submitted = f.launchRequests[1];
    assert.equal(submitted.workspaceId, 'workspace');
    assert.equal(submitted.directory, '/fixture');
    assert.equal(submitted.text, composer.prompt);
    assert.deepEqual(submitted.config, composer.agent);
    assert.equal('attachments' in submitted, false);
    assert.ok(submitted.at > Date.now());
    assert.ok(
      f.renderer.root
        .findAllByType('Text')
        .some((node) => node.props.children === 'Schedule saved'),
    );
  } finally {
    await f.dispose();
  }
});

test('client bundle uses native themed controls in wide/compact and light/dark simulations', async () => {
  assert.ok((await bundle('client')).length > 0);
  for (const compact of [false, true])
    for (const dark of [false, true]) {
      const f = await clientFixture({ compact, dark });
      try {
        assert.equal(f.pills.length, 2);
        assert.equal(f.pills.find((p) => p.id === 'queue').button.visible, false);
        assert.ok(f.pills.every((p) => p.button.behavior.kind === 'popover'));
        assert.equal(f.openCount(), 0);
        assert.deepEqual([...f.slash.keys()], ['evo-queue', 'evo-send', 'evo-retry']);
        for (const text of f.renderer.root.findAllByType('Text'))
          assert.ok(text.props.style?.color, 'Every text uses theme color');
        const popScrollViews = f.renderer.root.findAllByType('ScrollView');
        assert.equal(
          popScrollViews.length,
          1,
          'Popover owns its ScrollView inside Paseo raw bounded canvas',
        );
        assert.ok(
          (popScrollViews[0].props.contentContainerStyle?.paddingHorizontal ?? 0) >= 12,
          'Popover ScrollView provides horizontal inset padding',
        );
        assert.equal(popScrollViews[0].props.keyboardShouldPersistTaps, 'handled');
        assert.equal(
          f.renderer.root
            .findAllByType('TextInput')
            .some((n) => n.props.accessibilityLabel === 'Message'),
          true,
        );
        assert.equal(f.renderer.root.findAllByType('SettingsSwitch').length, 0);
        assert.ok(
          f.renderer.root
            .findAllByType('Pressable')
            .every((n) => !['Automation', 'Goal'].includes(n.props.accessibilityLabel)),
        );
        assert.ok(f.settingsScreens.has('automation'));
        assert.ok(
          f.renderer.root
            .findAllByType('TextInput')
            .some((n) => n.props.accessibilityLabel === 'Date'),
        );
        assert.ok(
          f.renderer.root
            .findAllByType('TextInput')
            .some((n) => n.props.accessibilityLabel === 'Time'),
        );
      } finally {
        await f.dispose();
      }
      assert.equal(f.pills[0].removed, true);
    }
});

test('simulated queue RPC failure preserves input and retries with the same request ID', async () => {
  const f = await clientFixture();
  try {
    f.setFail(true);
    await act(async () =>
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message')
        .props.onChangeText('keep this message'),
    );
    assert.ok(!buttons(f).includes('Queue without sending'));
    await f.press('Schedule message');
    const id = f.request().requestId;
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.value,
      'keep this message',
    );
    f.setFail(false);
    await f.press('Schedule message');
    assert.equal(f.request().requestId, id);
    await f.press('Send later');
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.value,
      '',
    );
  } finally {
    await f.dispose();
  }
});

test('unconfigured UI shows connection controls and no automation switches', async () => {
  const f = await clientFixture({ connected: false });
  try {
    assert.equal(f.renderer.root.findAllByType('SettingsSwitch').length, 0);
    assert.ok(
      f.renderer.root
        .findAllByType('TextInput')
        .some((n) => n.props.accessibilityLabel === 'Paseo home'),
    );
  } finally {
    await f.dispose();
  }
});

test('empty queue is hidden; pending and uncertain messages remain reachable across refresh failures', async () => {
  const f = await clientFixture();
  const entry = f.pills.find((p) => p.id === 'queue');
  try {
    assert.equal(entry.button.visible, false);
    f.state.jobs.push(
      { id: 'one', agentId: 'a', status: 'queued' },
      { id: 'two', agentId: 'a', status: 'unknown' },
      { id: 'three', agentId: 'other-agent', status: 'queued' },
      { id: 'four', agentId: 'a', status: 'sent' },
    );
    await f.refresh();
    assert.equal(entry.button.visible, true);
    assert.equal(f.resolveText(entry.button.label), 'Queue · 2');
    assert.equal(f.pills.length, 2, 'Directory refresh preserves the open popup registration');
    assert.ok(f.pills.every((p) => !p.removed));
    f.state.jobs.length = 0;
    await f.refresh(true);
    assert.equal(entry.button.visible, true, 'Connection failure does not imply an empty queue');
    await f.refresh();
    assert.equal(entry.button.visible, false);
    assert.equal(f.pills.find((p) => p.id === 'schedule').button.visible, undefined);
  } finally {
    await f.dispose();
  }
});

test('queue counts use the actual host translation runtime and update in both app languages', async () => {
  const f = await clientFixture();
  try {
    const entry = f.pills.find((p) => p.id === 'queue');
    f.state.jobs.push({ id: 'one', agentId: 'a', status: 'queued' });
    await f.refresh();
    assert.equal(f.resolveText(entry.button.label), 'Queue · 1');
    await f.setLocale('zh-CN');
    assert.equal(f.resolveText(entry.button.label), '队列 · 1');
    f.state.jobs.push({ id: 'two', agentId: 'a', status: 'queued' });
    await f.refresh();
    assert.equal(f.resolveText(entry.button.label), '队列 · 2');
    f.state.jobs.length = 0;
    await f.refresh();
    assert.equal(entry.button.visible, false);
  } finally {
    await f.dispose();
  }
});

test('composer popover schedules quota recovery without a slash command or workspace tab', async () => {
  const f = await clientFixture();
  try {
    await act(async () => {
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message')
        .props.onChangeText('resume this conversation');
      f.renderer.root
        .findAllByType('Pressable')
        .find((n) => n.props.accessibilityLabel === 'After quota')
        .props.onPress();
    });
    await f.press('Schedule message');
    assert.deepEqual(f.request().trigger, { kind: 'quota', delay: { min: 2, max: 5 } });
    assert.equal(f.request().agentId, 'a');
    assert.equal(f.request().text, 'resume this conversation');
    assert.equal(f.openCount(), 0);
    assert.equal(f.pills.find((p) => p.id === 'queue').button.visible, true);
    await f.invokeSlash('evo-retry');
    await f.reopen('settings');
    assert.ok(
      f.renderer.root.findAllByType('SettingsSwitch').every((n) => n.props.value === false),
    );
  } finally {
    await f.dispose();
  }
});

test('closing and reopening a failed schedule keeps its draft and request ID within the same conversation', async () => {
  const f = await clientFixture();
  try {
    await act(async () =>
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message')
        .props.onChangeText('retain me'),
    );
    f.setFail(true);
    await f.press('Schedule message');
    const id = f.request().requestId;
    await f.reopen('schedule', 'other-agent');
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.value,
      '',
    );
    await f.reopen();
    const input = f.renderer.root
      .findAllByType('TextInput')
      .find((n) => n.props.accessibilityLabel === 'Message');
    assert.equal(input.props.value, 'retain me');
    assert.equal(
      input.props.editable,
      false,
      'Unconfirmed payload cannot be changed into a second request',
    );
    f.setFail(false);
    await f.press('Schedule message');
    assert.equal(f.request().requestId, id);
    assert.equal(f.state.jobs.length, 1);
    await f.reopen();
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.value,
      '',
    );
  } finally {
    await f.dispose();
  }
});

test('a past time is rejected before submission and leaves the form editable', async () => {
  const f = await clientFixture();
  try {
    await act(async () => {
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message')
        .props.onChangeText('later');
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Date')
        .props.onChangeText('2000-01-01');
    });
    await f.press('Schedule message');
    assert.equal(f.request(), undefined);
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.editable,
      true,
    );
    await f.press('In 10 min');
    await f.press('Schedule message');
    assert.equal(f.request().text, 'later');
  } finally {
    await f.dispose();
  }
});

test('a definite server rejection unlocks correction, while a lost reply is reconciled from the queue', async () => {
  const f = await clientFixture();
  try {
    await act(async () =>
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message')
        .props.onChangeText('retained'),
    );
    f.setRejected('Session unavailable');
    await f.press('Schedule message');
    const rejectedId = f.request().requestId;
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.editable,
      true,
    );
    f.setRejected(null);
    f.setFail('after-write');
    await f.press('Schedule message');
    assert.notEqual(f.request().requestId, rejectedId);
    assert.equal(f.state.jobs.length, 1);
    await f.refresh();
    await f.press('Send later');
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.value,
      '',
    );
    assert.equal(f.state.jobs.length, 1);
  } finally {
    await f.dispose();
  }
});

test('retargeting a mounted popup cannot carry a draft into another conversation', async () => {
  const f = await clientFixture();
  try {
    await act(async () =>
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message')
        .props.onChangeText('conversation a only'),
    );
    await f.retarget('b');
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.value,
      '',
    );
    await f.retarget('a');
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Message').props.value,
      'conversation a only',
    );
    await f.press('Schedule message');
    assert.equal(f.request().agentId, 'a');
  } finally {
    await f.dispose();
  }
});

test('continuation is configured only in plugin settings and opening settings never creates work', async () => {
  const f = await clientFixture();
  try {
    assert.equal(f.slash.has('evo-goal'), false);
    assert.equal(f.renderer.root.findAllByType('SettingsSwitch').length, 0);
    await f.reopen('settings');
    assert.equal(
      f.renderer.root.findAllByType('SettingsSwitch').length,
      0,
      'No conversation is selected implicitly',
    );
    await f.invokeSlash('evo-retry');
    assert.deepEqual(f.openedSettings, ['automation']);
    await f.reopen('settings');
    assert.equal(f.renderer.root.findAllByType('SettingsSwitch').length, 2);
    assert.equal(f.renderer.root.findAllByType('SettingsInput').length, 0);
    assert.equal(f.renderer.root.findAllByType('SettingsAction').length, 0);
    assert.ok(
      f.renderer.root.findAllByType('SettingsSwitch').every((n) => n.props.value === false),
    );
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .some((n) => n.props.accessibilityLabel === 'Message'),
      false,
    );
    assert.equal(f.state.jobs.length, 0, 'Opening settings never creates work');
  } finally {
    await f.dispose();
  }
});

const messageInput = (f) =>
  f.renderer.root.findAllByType('TextInput').find((n) => n.props.accessibilityLabel === 'Message');
const enterMessage = (f, text) => act(async () => messageInput(f).props.onChangeText(text));
const buttons = (f) =>
  f.renderer.root.findAllByType('Pressable').map((n) => n.props.accessibilityLabel);

test('queue editing opens directly without pausing, keeps a separate draft and restores it across popup and conversation changes', async () => {
  const f = await clientFixture();
  try {
    await enterMessage(f, 'scheduled original');
    await f.press('After quota');
    await f.press('Schedule message');
    const job = f.state.jobs[0];
    const originalId = job.id;
    await f.press('Send later');
    await enterMessage(f, 'unrelated new draft');
    await f.press('Queue 1');
    await f.press('Edit');
    assert.equal(f.mutations.length, 0, 'Opening edit does not issue a pause RPC');
    assert.equal(messageInput(f).props.value, 'scheduled original');
    assert.ok(!buttons(f).includes('Save paused'));
    await enterMessage(f, 'revised content');
    await f.retarget('another-agent');
    assert.equal(messageInput(f).props.value, '');
    await f.retarget('a');
    assert.equal(messageInput(f).props.value, 'revised content');
    await f.reopen('queue');
    assert.equal(
      messageInput(f),
      undefined,
      'The queue entry always opens its list, including while an edit is saved',
    );
    await f.press('Continue editing');
    assert.equal(messageInput(f).props.value, 'revised content');
    await f.press('Save changes');
    assert.equal(f.state.jobs.length, 1);
    assert.equal(job.id, originalId);
    assert.equal(job.text, 'revised content');
    assert.deepEqual(job.trigger, { kind: 'quota', delay: { min: 2, max: 5 } });
    await f.press('Send later');
    assert.equal(messageInput(f).props.value, 'unrelated new draft');
  } finally {
    await f.dispose();
  }
});

test('discarding an edit leaves the original intact; withdrawing removes it and keeps its history', async () => {
  const f = await clientFixture();
  try {
    await enterMessage(f, 'original');
    await f.press('Schedule message');
    await f.press('Edit');
    await enterMessage(f, 'unsaved');
    await f.press('Discard edit');
    assert.equal(f.state.jobs[0].text, 'original');
    assert.equal(f.state.jobs[0].status, 'queued');
    await f.press('Withdraw');
    assert.equal(f.state.jobs[0].status, 'canceled');
    assert.equal(f.pills.find((p) => p.id === 'queue').button.visible, false);
    assert.ok(!buttons(f).includes('Withdraw'));
    await f.press('Delivery history');
    assert.ok(JSON.stringify(f.renderer.toJSON()).includes('Withdrawn'));
    assert.ok(buttons(f).includes('Copy full message'));
  } finally {
    await f.dispose();
  }
});

test('a lost save acknowledgement reconciles without duplicating edits', async () => {
  const f = await clientFixture();
  try {
    await enterMessage(f, 'original');
    await f.press('Schedule message');
    await f.press('Edit');
    await enterMessage(f, 'saved once');
    f.setFail('after-write');
    await f.press('Save changes');
    await f.refresh();
    assert.equal(messageInput(f), undefined);
    assert.equal(f.state.jobs.length, 1);
    assert.equal(f.state.jobs[0].text, 'saved once');
    assert.equal(f.mutations.filter((m) => m.action === 'edit').length, 1);
  } finally {
    await f.dispose();
  }
});

test('unconfirmed edit locks its payload and reuses its receipt after reopening', async () => {
  const f = await clientFixture();
  try {
    await enterMessage(f, 'original');
    await f.press('Schedule message');
    await f.press('Edit');
    await enterMessage(f, 'retry safely');
    f.setFail(true);
    await f.press('Save changes');
    const attempted = f.mutations.at(-1);
    await f.reopen();
    assert.equal(messageInput(f).props.value, 'retry safely');
    assert.equal(messageInput(f).props.editable, false);
    f.setFail(false);
    await f.press('Save changes');
    assert.equal(f.mutations.at(-1).requestId, attempted.requestId);
    assert.equal(f.state.jobs.length, 1);
    assert.equal(f.state.jobs[0].text, 'retry safely');
  } finally {
    await f.dispose();
  }
});

test('dispatching and uncertain outcomes do not offer edit or withdrawal', async () => {
  const f = await clientFixture();
  try {
    await enterMessage(f, 'original');
    await f.press('Schedule message');
    for (const status of ['dispatching', 'unknown', 'queued']) {
      f.state.jobs[0].status = status;
      if (status === 'queued') f.state.jobs[0].recoveryAttempts = 1;
      await f.refresh();
      assert.ok(!buttons(f).includes('Edit'));
      assert.ok(!buttons(f).includes('Withdraw'));
      assert.equal(buttons(f).includes('Dismiss after review'), status !== 'dispatching');
    }
  } finally {
    await f.dispose();
  }
});

test('secondary queue actions stay reachable without exposing pause controls', async () => {
  const f = await clientFixture();
  try {
    await enterMessage(
      f,
      'The entire queued message stays available even when its preview is shortened.',
    );
    await f.press('Schedule message');
    assert.ok(buttons(f).includes('Edit'));
    assert.ok(buttons(f).includes('Withdraw'));
    assert.ok(!buttons(f).includes('Copy full message'));
    assert.ok(!buttons(f).includes('Delivery history'), 'No empty history action');
    await f.press('More actions');
    assert.ok(!buttons(f).includes('Pause'));
    assert.ok(!buttons(f).includes('Allow scheduled delivery'));
    await f.press('Copy full message');
    assert.deepEqual(f.copied, [f.state.jobs[0].text]);
    await f.press('More actions');
    await f.press('Show full message');
    assert.ok(
      f.renderer.root
        .findAllByType('Text')
        .some(
          (n) => n.props.children === f.state.jobs[0].text && n.props.numberOfLines === undefined,
        ),
    );
  } finally {
    await f.dispose();
  }
});

test('scheduled delivery shows quota waiting states without pause controls or redundant copy', async () => {
  const f = await clientFixture();
  try {
    const texts = () => f.renderer.root.findAllByType('Text').map((n) => String(n.props.children));
    assert.ok(
      !texts().some((t) =>
        t.includes('Sends this message at the chosen time, including during an active turn.'),
      ),
      'Redundant compose description should be removed',
    );
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    assert.ok(!texts().some((t) => t.includes(tz)), 'Timezone prefix should not be shown');
    await enterMessage(f, 'first');
    await f.press('Schedule message');
    await f.reopen();
    await enterMessage(f, 'second');
    await f.press('Schedule message');
    f.state.policies.a = { automatic: false, paused: true, notice: 'manual-input' };
    await f.refresh();
    assert.ok(!buttons(f).includes('Pause all delivery'));
    assert.ok(
      !texts().includes('Continuation paused for this session'),
      'Paused continuation banner should not clutter normal queue when automation is off',
    );
    f.state.policies.a = { automatic: true, retry: true, paused: true, notice: 'manual-input' };
    await f.refresh();
    assert.ok(texts().includes('Continuation paused for this session'));
    for (const job of f.state.jobs) {
      job.trigger = { kind: 'quota', delay: { min: 5, max: 10 } };
      job.dueAt = null;
      job.wait = 'quota-exhausted';
    }
    await f.refresh();
    assert.ok(!buttons(f).includes('Pause all delivery'));
    assert.ok(texts().includes('Waiting for quota recovery'));
    f.state.jobs[0].wait = 'quota-auth';
    await f.refresh();
    assert.ok(
      texts().includes('Quota auth error; waiting'),
      'A quota error shows its waiting status instead of paused',
    );
    f.state.jobs[0].wait = 'quota-session-unloaded';
    f.state.jobs[0].quotaRetryAt = Date.now() + 52_000;
    await f.refresh();
    assert.ok(
      texts().some((text) =>
        /Reload the conversation to identify its quota account · Next check in ~\d+s/.test(text),
      ),
    );
    f.state.jobs[0].wait = 'quota-report-missing';
    f.state.jobs[0].quotaRetryAt = Date.now() - 1000;
    await f.refresh();
    assert.ok(texts().includes('Could not verify the original quota report · Next check pending'));
  } finally {
    await f.dispose();
  }
});

test('a concurrent queue change disables stale saves and updating edit version refreshes the revision', async () => {
  const f = await clientFixture();
  try {
    await enterMessage(f, 'original');
    await f.press('Schedule message');
    await f.press('Edit');
    await enterMessage(f, 'local changes');
    f.state.jobs[0].revision++;
    await f.refresh();
    const save = f.renderer.root
      .findAllByType('Pressable')
      .find((n) => n.props.accessibilityLabel === 'Save changes');
    assert.equal(save.props.disabled, true);
    await f.press('Update edit version');
    assert.equal(messageInput(f).props.value, 'local changes');
    await f.press('Save changes');
    assert.equal(f.state.jobs[0].text, 'local changes');
    assert.equal(f.state.jobs[0].status, 'queued');
  } finally {
    await f.dispose();
  }
});

test('After quota follows the conversation subscription without a subscription picker in English and Chinese', async () => {
  for (const locale of ['en', 'zh-CN'])
    for (const compact of [false, true]) {
      const f = await clientFixture({
        locale,
        compact,
        dark: compact,
      });
      try {
        await f.press(locale === 'zh-CN' ? '额度恢复' : 'After quota');
        for (const text of f.renderer.root.findAllByType('Text'))
          assert.ok(text.props.style?.color, 'Every After quota text uses theme color');
        assert.equal(
          f.renderer.root.findAllByType('ScrollView').length,
          1,
          'Popover keeps a single ScrollView in After quota mode',
        );
        assert.equal(f.renderer.root.findAllByType('SettingsSwitch').length, 0);
        assert.equal(
          buttons(f).some((label) => label === 'Quota subscription' || label === '订阅额度'),
          false,
          'Subscription picker must not appear on After quota',
        );
        await f.press(locale === 'zh-CN' ? '5–10 分钟' : '5–10 min');
        const msgInput = f.renderer.root
          .findAllByType('TextInput')
          .find(
            (n) => n.props.accessibilityLabel === (locale === 'zh-CN' ? '消息内容' : 'Message'),
          );
        await act(async () => msgInput.props.onChangeText('resume on conversation sub'));
        await f.press(locale === 'zh-CN' ? '安排发送' : 'Schedule message');
        assert.deepEqual(f.request().trigger, {
          kind: 'quota',
          delay: { min: 5, max: 10 },
        });
        f.state.jobs[0].wait = 'quota-report-missing';
        f.state.jobs[0].quotaRetryAt = Date.now() + 60_000;
        await f.refresh();
        const retry =
          locale === 'zh-CN'
            ? /无法确认原账户的额度报告 · 约 \d+ 秒后再查/
            : /Could not verify the original quota report · Next check in ~\d+s/;
        assert.ok(f.renderer.root.findAllByType('Text').some((n) => retry.test(n.props.children)));
      } finally {
        await f.dispose();
      }
    }
});

test('composer draft pull populates compose message from active agent composer', async () => {
  const f = await clientFixture({
    composer: { prompt: 'Continue with PR review' },
  });
  try {
    await f.press('Use composer text');
    assert.equal(messageInput(f).props.value, 'Continue with PR review');
  } finally {
    await f.dispose();
  }
});

const setting = (f, type, label) =>
  f.renderer.root.findAllByType(type).find((n) => n.props.label === label)?.props;
const toggleRule = (f, label, value) =>
  act(async () => setting(f, 'SettingsSwitch', label).onValueChange(value));
const ruleInput = (f, label) =>
  f.renderer.root.findAllByType('TextInput').find((n) => n.props.accessibilityLabel === label)
    ?.props;
const editRule = (f, label, text) => act(async () => ruleInput(f, label).onChangeText(text));
const saveDisabled = (f) =>
  f.renderer.root
    .findAllByType('Pressable')
    .find((n) => n.props.accessibilityLabel === 'Save settings').props.disabled;

test('auto-resume picker searches recent conversations and keeps edits isolated across switches and remounts', async () => {
  const conversations = [
    { id: 'a', title: 'Review', provider: 'claude', cwd: '/dev/Alpha' },
    {
      id: 'b',
      title: 'Release',
      provider: 'codex',
      cwd: 'C:\\dev\\Beta',
      updatedAt: '2026-11-15T10:30Z',
    },
    { id: 'c', title: 'Archived', provider: 'codex', archivedAt: '2026-11-15T10:30Z' },
    { id: 'd', title: 'Hidden', provider: 'codex', internal: true },
    ...Array.from({ length: 4 }, (_, i) => ({
      id: 'copy-' + i,
      title: 'Same title',
      provider: 'claude',
      cwd: '/dev/tools',
    })),
  ];
  const f = await clientFixture({ surface: 'settings', conversations, compact: true });
  try {
    const search = 'Search conversations, projects or providers';
    const review = 'Review · Claude · Alpha';
    const release = 'Release · Codex · Beta';
    assert.ok(buttons(f).indexOf(release) < buttons(f).indexOf(review));
    assert.ok(buttons(f).includes('Show more conversations'));
    await f.press('Show more conversations');
    assert.ok(buttons(f).includes('Same title · Claude · tools · copy-3'));
    assert.ok(!buttons(f).some((s) => s?.includes('Hidden') || s?.includes('Archived')));
    await editRule(f, search, 'CoPy-3');
    assert.ok(!buttons(f).includes(review));
    assert.ok(buttons(f).includes('Same title · Claude · tools · copy-3'));
    await editRule(f, search, 'no matches');
    assert.ok(!buttons(f).includes(release));
    await f.press('Clear search');
    await editRule(f, search, 'alpha');
    await f.press(review);
    await toggleRule(f, 'Retry temporary errors', true);
    await f.press('Message and attempts');
    await editRule(f, 'Continuation message', 'local draft');
    await f.press('Switch conversation');
    await f.press(release);
    assert.equal(setting(f, 'SettingsSwitch', 'Retry temporary errors').value, false);
    await toggleRule(f, 'Continue after quota recovery', true);
    assert.equal(saveDisabled(f), true);
    await f.press('Switch conversation');
    await f.press('Cancel');
    assert.equal(setting(f, 'SettingsSwitch', 'Continue after quota recovery').value, true);
    await f.press('Switch conversation');
    await f.press(review);
    await f.reopen('settings');
    assert.equal(ruleInput(f, 'Continuation message').value, 'local draft');
    assert.equal(f.policyRequests.length, 0);
    await f.press('Save settings');
    assert.equal(f.policyRequests.length, 1);
    assert.equal(f.policyRequests[0].agentId, 'a');
    assert.equal(f.policyRequests[0].values.continueText, 'local draft');
    await f.press('Switch conversation');
    await f.press(release);
    assert.equal(setting(f, 'SettingsSwitch', 'Continue after quota recovery').value, true);
    await f.press('Discard changes');
    await f.reopen('settings');
    assert.equal(setting(f, 'SettingsSwitch', 'Continue after quota recovery').value, false);
  } finally {
    await f.dispose();
  }
});

test('auto-resume presets replace invalid custom delays and the stepper enforces both bounds', async () => {
  const f = await clientFixture({ provider: 'claude' });
  try {
    await f.invokeSlash('evo-retry');
    await f.reopen('settings');
    await toggleRule(f, 'Continue after quota recovery', true);
    await f.press('Custom');
    await editRule(f, 'Delay after recovery (minutes)', '5-1');
    assert.equal(saveDisabled(f), true);
    await f.press('2–5 min');
    assert.equal(saveDisabled(f), false);
    await f.press('Message and attempts');
    const disabled = (label) =>
      f.renderer.root.findAllByType('Pressable').find((n) => n.props.accessibilityLabel === label)
        .props.disabled;
    for (let i = 0; i < 4; i++) await f.press('Decrease limit');
    assert.equal(disabled('Decrease limit'), true);
    for (let i = 0; i < 9; i++) await f.press('Increase limit');
    assert.equal(disabled('Increase limit'), true);
    await f.press('Message and attempts');
    assert.equal(ruleInput(f, 'Continuation message'), undefined);
    await f.press('Save settings');
    assert.equal(f.policyRequests[0].values.maxRetries, 10);
    assert.deepEqual(f.policyRequests[0].values.delay, { min: 2, max: 5 });
  } finally {
    await f.dispose();
  }
});

test('quota-only auto-resume needs explicit Codex confirmation and validates minutes and shared limits', async () => {
  const f = await clientFixture();
  try {
    f.state.policies.a = {
      automatic: false,
      paused: true,
      retry: true,
      nativeGoalOff: true,
      notice: 'manual-input',
    };
    await f.invokeSlash('evo-retry');
    await f.reopen('settings');
    assert.ok(!buttons(f).includes('Resume after review'));
    assert.equal(setting(f, 'SettingsSwitch', 'Retry temporary errors').value, false);
    await toggleRule(f, 'Continue after quota recovery', true);
    assert.equal(saveDisabled(f), true);
    await act(async () => setting(f, 'SettingsAction', 'Native Codex /goal').onPress());
    assert.equal(saveDisabled(f), false);
    const delay = 'Delay after recovery (minutes)';
    assert.equal(ruleInput(f, delay), undefined);
    await f.press('Custom');
    for (const value of ['5-2', '', '1441', '1.2', '-1']) {
      await editRule(f, delay, value);
      assert.ok(
        f.renderer.root
          .findAllByType('Text')
          .some((n) => String(n.props.children).includes('whole minutes')),
      );
      assert.equal(saveDisabled(f), true);
    }
    await editRule(f, delay, '0 – 4');
    await f.press('Message and attempts');
    await f.press('Decrease limit');
    await f.press('Decrease limit');
    await editRule(f, 'Continuation message', ' '.repeat(2));
    assert.equal(saveDisabled(f), true);
    await editRule(f, 'Continuation message', 'x'.repeat(4001));
    assert.equal(saveDisabled(f), true);
    await editRule(f, 'Continuation message', '  go on  ');
    assert.equal(saveDisabled(f), false);
    await f.press('Save settings');
    assert.deepEqual(f.policyRequests[0].values, {
      automatic: true,
      retry: false,
      quotaResume: true,
      paused: false,
      nativeGoalOff: true,
      delay: { min: 0, max: 4 },
      maxRetries: 3,
      continueText: 'go on',
    });
    assert.equal(f.state.jobs.length, 0);
    await editRule(f, delay, 'bad');
    await toggleRule(f, 'Continue after quota recovery', false);
    assert.equal(ruleInput(f, delay), undefined);
    assert.equal(ruleInput(f, 'Continuation message'), undefined);
    assert.equal(saveDisabled(f), false, 'Hidden fields cannot prevent disabling');
    await f.press('Save settings');
    assert.equal(f.policyRequests[1].values.automatic, false);
    assert.equal(f.policyRequests[1].values.nativeGoalOff, false);
    assert.deepEqual(f.policyRequests[1].values.delay, { min: 0, max: 4 });
  } finally {
    await f.dispose();
  }
});

test('retry alone has no quota or Codex controls on Claude and hidden invalid fields never block saving', async () => {
  const f = await clientFixture({ provider: 'claude', locale: 'zh-CN', dark: true, compact: true });
  try {
    await f.invokeSlash('evo-retry');
    await f.reopen('settings');
    await toggleRule(f, '临时错误后重试', true);
    assert.equal(ruleInput(f, '恢复后等待（分钟）'), undefined);
    assert.ok(buttons(f).includes('继续消息与次数'));
    assert.equal(f.renderer.root.findAllByType('SettingsAction').length, 0);
    await toggleRule(f, '额度恢复后继续', true);
    await f.press('自定义');
    await editRule(f, '恢复后等待（分钟）', 'abc');
    await toggleRule(f, '额度恢复后继续', false);
    f.state.revision++;
    await f.refresh();
    await f.press('保存设置');
    assert.equal(f.policyRequests[0].revision, 1);
    assert.deepEqual(f.policyRequests[0].values, {
      automatic: true,
      retry: true,
      quotaResume: false,
      paused: false,
      nativeGoalOff: false,
      delay: { min: 2, max: 5 },
      maxRetries: 5,
      continueText: 'continue',
    });
    await toggleRule(f, '额度恢复后继续', true);
    await f.press('不等待');
    await f.press('保存设置');
    assert.deepEqual(f.policyRequests[1].values.delay, { min: 0, max: 0 });
  } finally {
    await f.dispose();
  }
});

test('continuation drafts survive failures and cannot overwrite or silently lift a new pause', async () => {
  const f = await clientFixture();
  try {
    f.state.policies.a = { automatic: true, retry: true, nativeGoalOff: true };
    await f.invokeSlash('evo-retry');
    await f.reopen('settings');
    await f.press('Message and attempts');
    await editRule(f, 'Continuation message', 'saved later');
    f.setFail(true);
    await f.press('Save settings');
    assert.equal(ruleInput(f, 'Continuation message').value, 'saved later');
    f.setFail(false);
    f.state.policies.a.paused = true;
    f.state.policies.a.notice = 'retry-budget';
    f.state.revision++;
    await f.refresh();
    assert.equal(saveDisabled(f), true);
    await f.press('Reload settings');
    await f.press('Message and attempts');
    await editRule(f, 'Continuation message', 'after review');
    const resume = f.renderer.root
      .findAllByType('Pressable')
      .find((n) => n.props.accessibilityLabel === 'Resume after review');
    assert.equal(resume.props.disabled, true);
    await f.press('Save and stay paused');
    assert.equal(f.policyRequests.at(-1).values.paused, true);
    await f.press('Resume after review');
    assert.equal(f.policyRequests.at(-1).values.paused, false);
    assert.equal(f.policyRequests.at(-1).values.continueText, 'after review');
  } finally {
    await f.dispose();
  }
});

test('scheduled conversation draft normalizes empty options and schedules a future time', async () => {
  const composer = {
    context: 'draft',
    prompt: 'Start at chosen time',
    agent: {
      provider: 'claude',
      model: '',
      mode: '',
      thinking: '',
      options: {},
    },
  };
  const f = await clientFixture({
    surface: 'launch-composer',
    composer,
  });
  try {
    await act(async () => f.renderer.root.findByType('Action').props.onPress());
    await f.reopen('launch-screen', 'h');
    await act(async () =>
      f.renderer.root.findByType('SettingsSelect').props.onValueChange('workspace'),
    );
    assert.equal(buttons(f).includes('After quota'), false);
    await f.press('In 10 min');
    // The host can remount the screen when switching between compact and wide layouts.
    const savedTime = f.renderer.root
      .findAllByType('TextInput')
      .find((n) => n.props.accessibilityLabel === 'Start time').props.value;
    await f.reopen('launch-screen', 'h');
    assert.equal(f.renderer.root.findByType('SettingsSelect').props.value, 'workspace');
    assert.equal(
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === 'Start time').props.value,
      savedTime,
    );
    await f.press('Confirm schedule');
    assert.equal(f.launchRequests.length, 1);
    const submitted = f.launchRequests[0];
    assert.deepEqual(submitted.config, {
      provider: 'claude',
      model: null,
      mode: null,
      thinking: null,
      options: {},
    });
    assert.ok(submitted.at > Date.now());
  } finally {
    await f.dispose();
  }
});

test('0.18 sidebar footer, workspace row badge, and notification open handler track dynamic state', async () => {
  const f = await clientFixture();
  try {
    await f.reopen('sidebar-footer');
    assert.equal(f.renderer.root.findAllByType('SidebarRow').length, 0);
    f.launches.push({
      id: 'l-1',
      workspaceId: 'workspace',
      status: 'scheduled',
      problem: null,
    });
    await f.reopen('sidebar-footer');
    const row = f.renderer.root.findByType('SidebarRow');
    assert.equal(row.props.label, 'Scheduled · 1');

    await f.reopen('workspace-badge');
    const mutedBadge = f.renderer.root.findByType('WorkspaceRowBadge');
    assert.equal(mutedBadge.props.label, '1');
    assert.equal(mutedBadge.props.tone, 'muted');

    f.launches[0].problem = 'workspace';
    f.state.jobs.push({ id: 'j-1', agentId: 'a', status: 'queued' });
    await f.reopen('workspace-badge');
    const warnBadge = f.renderer.root.findByType('WorkspaceRowBadge');
    assert.equal(warnBadge.props.label, '2');
    assert.equal(warnBadge.props.tone, 'warning');

    assert.equal(f.notificationOpenHandlers.length, 1);
    const openedAgents = [];
    f.notificationOpenHandlers[0]({
      event: { data: { agentId: 'a' } },
      openScreen: () => {},
      navigation: {
        openAgent(arg) {
          openedAgents.push(arg);
        },
      },
    });
    assert.deepEqual(JSON.parse(JSON.stringify(openedAgents)), [{ agentId: 'a', focusHost: true }]);
  } finally {
    await f.dispose();
  }
});

test('scheduled launch cards allow direct editing and withdrawal without pause controls', async () => {
  const f = await clientFixture({
    surface: 'launch-screen',
    launches: [
      {
        id: 'l-edit-1',
        requestId: 'req-1',
        serverId: 'h',
        agentId: 'a-1',
        workspaceId: 'workspace',
        workspaceName: 'Development',
        text: 'Full initial prompt text',
        preview: 'Full initial prompt text',
        at: Date.now() + 60 * 60_000,
        revision: 0,
        status: 'scheduled',
        problem: null,
      },
    ],
  });
  try {
    assert.ok(buttons(f).includes('Edit'));
    assert.ok(buttons(f).includes('Withdraw'));
    assert.ok(!buttons(f).includes('Pause'));
    assert.ok(!buttons(f).includes('Resume schedule'));
    await f.press('Edit');
    assert.equal(f.mutations.length, 0, 'Opening launch editor does not pause the launch');
    const promptInput = f.renderer.root
      .findAllByType('TextInput')
      .find((n) => n.props.accessibilityLabel === 'First message');
    assert.equal(promptInput.props.value, 'Full initial prompt text');
    await act(async () => promptInput.props.onChangeText('Updated launch prompt'));
    await f.press('Save changes');
    assert.equal(f.mutations[0].action, 'update');
    assert.equal(f.launches[0].text, 'Updated launch prompt');
    assert.equal(f.launches[0].status, 'scheduled');
    await f.press('Withdraw');
    assert.equal(f.launches[0].status, 'canceled');
  } finally {
    await f.dispose();
  }
});

test('server bundle stays in connecting status without error on transient startup failure and retries', async () => {
  const contribute = await evaluate('server');
  const handlers = new Map();
  const settings = {
    status: 'ready',
    revision: '1',
    values: { home: '/nonexistent-paseo-home-for-test', serverId: 'srv-1' },
  };
  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => settings,
      subscribe: () => () => {},
    }),
    handle: (contract, handler) => handlers.set(contract.name, { contract, handler }),
    addHook: () => () => {},
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    const view = await handlers.get('queue.view').handler({ agentId: 'a' });
    assert.equal(view.connected, false);
    assert.equal(view.connectionStatus, 'connecting');
    assert.equal(view.error, null);
    assert.equal(view.errorCode, null);
  } finally {
    await cleanup();
  }
});

test('disconnect and startup show calm reconnecting status instead of error or setup form and recover on host online', async () => {
  const f = await clientFixture({
    connected: false,
    connectionStatus: 'connecting',
    hostStatus: 'connecting',
  });
  try {
    const texts = () => f.renderer.root.findAllByType('Text').map((n) => String(n.props.children));
    assert.ok(texts().includes('Host disconnected, reconnecting…'));
    assert.ok(!texts().includes('Queue unavailable; try again'));
    assert.ok(!buttons(f).includes('Connect'), 'Connecting state must not show setup form');
    assert.ok(!buttons(f).includes('Refresh'), 'Connecting state must not require manual refresh');

    f.setViewFailure(true);
    await f.refresh();
    assert.ok(texts().includes('Host disconnected, reconnecting…'));
    assert.ok(!buttons(f).includes('Connect'));

    f.setViewFailure(false);
    f.setConnectionStatus('connected');
    f.setHostStatus('online');
    await f.reopen('queue');
    assert.ok(!texts().includes('Host disconnected, reconnecting…'));
  } finally {
    await f.dispose();
  }
});

function usageTexts(f) {
  return f.renderer.root
    .findAllByType('Text')
    .map((n) => [n.props.children].flat().join(''))
    .join('\n');
}

test('usage sidebar, summary, quota disclosure and direct pricing navigation', async () => {
  const footer = await clientFixture({ surface: 'usage-footer', locale: 'zh-CN' });
  try {
    const row = () => footer.renderer.root.findByType('Pressable');
    assert.equal(row().props.accessibilityLabel, 'Token 用量');
    assert.equal(row().props['aria-selected'], false);
    assert.equal(row().props.style({ pressed: false }).minHeight, 28);
    assert.equal(row().findByType('Icon').props.size, 16);
    const texts = row().findAllByType('Text');
    assert.deepEqual(
      texts.map((text) => text.props.children),
      ['Token 用量', '≈$1.42'],
    );
    assert.ok(texts.every((text) => text.props.style.fontSize === 12));
    await act(async () => row().props.onPress());
    assert.equal(footer.openedScreen()?.screenId, 'usage');
    footer.theme.fontSize = { sm: 13 };
    await footer.retarget('a');
    assert.equal(row().props['aria-selected'], true);
    assert.ok(
      row()
        .findAllByType('Text')
        .every((text) => text.props.style.fontSize === 13),
    );
  } finally {
    await footer.dispose();
  }

  const compact = await clientFixture({ surface: 'usage-footer', compact: true });
  try {
    const row = compact.renderer.root.findByType('SidebarRow');
    assert.equal(row.props.icon, 'BarChart3');
    assert.equal(row.props.label, 'Token usage');
    await act(async () => row.props.onPress());
    assert.equal(compact.openedScreen()?.screenId, 'usage');
  } finally {
    await compact.dispose();
  }

  const screen = await clientFixture({ surface: 'usage-screen', locale: 'zh-CN' });
  try {
    const texts = usageTexts(screen);
    assert.match(texts, /当前订阅额度/);
    assert.doesNotMatch(texts, /模式 A|估算可信度|未缓存输入/);
    assert.match(texts, /claude-opus-5-5/);
    assert.match(texts, /\$1\.42/);
    const quota = screen.renderer.root
      .findAllByType('Pressable')
      .find((node) =>
        node.findAllByType('Text').some((child) => String(child.props.children).endsWith('会话')),
      );
    await act(async () => quota.props.onPress());
    assert.match(usageTexts(screen), /估算可信度/);
    assert.match(usageTexts(screen), /\$45\.60 \/ \$60\.00/);
    assert.doesNotMatch(usageTexts(screen), /[·•]/);
    assert.match(
      usageTexts(screen),
      /本期 Paseo 用量\nTokens\n费用\n预估占比\nclaude-opus-5-5\n500K\n\$14\.40\n24%/,
    );
    assert.equal(screen.renderer.root.findAllByType('TextInput').length, 0);
    await screen.press('单价与数据');
    assert.deepEqual(screen.openedSettings, ['pricing']);
  } finally {
    await screen.dispose();
  }
});

test('quota groups keep accounts separate and prioritize live limits before filtering locally', async () => {
  const now = Date.now();
  const card = (provider, account, windowLabel, usedPct, overrides = {}) => ({
    sourceLabel: provider,
    sourceId: provider.toLowerCase(),
    reportId: account,
    windowKey: [provider, account, windowLabel].join(':'),
    accountLabel: account,
    planLabel: 'Pro',
    usedPct,
    remainingPct: 100 - usedPct,
    windowLabel,
    fetchedAt: now,
    resetsAt: new Date(now + 7_200_000).toISOString(),
    etaToLimitMs: null,
    projectedPctAtReset: null,
    burnRatePctPerHour: null,
    burnRateUsdPerHour: null,
    estimatedBudgetUsd: null,
    estimatedRemainingUsd: null,
    modelShares: [],
    windowLocalTokens: 0,
    windowLocalCostUsd: 0,
    ...overrides,
  });
  const quotas = [
    card('Archive', 'old', 'Monthly', 100, { resetsAt: new Date(now - 1000).toISOString() }),
    card('Gemini', 'personal', 'Daily', 12),
    card('Claude', 'home', 'Session', 10),
    card('Claude', 'work', 'Weekly', 94),
    card('Claude', 'home', 'Weekly · Fable', 24, { etaToLimitMs: 3_600_000 }),
    card('Codex', 'team', '5 hours', 100),
  ];
  const f = await clientFixture({
    surface: 'usage-screen',
    compact: true,
    dark: true,
    usageResponse: () => ({ connected: true, rangeLabel: 'Today', byModel: [], quotas }),
  });
  const search = (value) =>
    act(async () => {
      f.renderer.root.findByType('TextInput').props.onChangeText(value);
    });
  const icons = () => f.renderer.root.findAllByType('ProviderIcon').map((n) => n.props.provider);
  try {
    assert.deepEqual(icons(), ['codex', 'claude', 'claude']);
    assert.match(usageTexts(f), /Session[\s\S]+Weekly Fable[\s\S]+Limit in ~1h/);
    assert.doesNotMatch(usageTexts(f), /[·•]|Archive|Gemini/);
    await f.press('Show all 5 subscriptions');
    assert.deepEqual(icons(), ['codex', 'claude', 'claude', 'gemini', 'archive']);
    assert.match(usageTexts(f), /Last 100%\nAwaiting update/);
    await f.press('Show fewer subscriptions');
    await search('  GEMINI ');
    assert.deepEqual(icons(), ['gemini']);
    await search('Home');
    assert.deepEqual(icons(), ['claude']);
    assert.doesNotMatch(usageTexts(f), /work/);
    await f.setLocale('zh-CN');
    assert.match(usageTexts(f), /会话[\s\S]+每周 Fable[\s\S]+预计 1 小时后用尽/);
    await search('unknown');
    assert.match(usageTexts(f), /没有匹配的订阅/);
    await f.press('清空搜索');
    assert.deepEqual(icons(), ['codex', 'claude', 'claude']);
    assert.equal(f.usageRequests.length, 1);
  } finally {
    await f.dispose();
  }
});

test('usage ranks and percentages use the selected metric across every model, including those beyond the preview', async () => {
  const rows = Array.from({ length: 14 }, (_, i) => ({
    provider: 'demo',
    model: 'test-' + i,
    totalTokens: i === 13 ? 700 : 100,
    costUsd: i === 0 ? 7 : i === 13 ? 0 : 1,
    cachedInputTokens: 0,
    uncachedInputTokens: 100,
    outputTokens: 0,
    turns: 1,
    cacheHitRate: 0,
    reportedCostUsd: 0,
    unpricedTokens: i === 13 ? 700 : 0,
  }));
  const f = await clientFixture({
    surface: 'usage-screen',
    compact: true,
    dark: true,
    usageResponse: () => ({
      connected: true,
      rangeLabel: '2026-12-16',
      summary: { totalTokens: 2000, costUsd: 19, unpricedTokens: 700, turns: 14, cacheHitRate: 0 },
      series: [],
      byModel: rows,
      quotas: [],
      availableProviders: ['demo'],
      availableModels: rows.map((r) => r.model),
    }),
  });
  try {
    assert.match(usageTexts(f), /test-13\n700\n35%/);
    assert.doesNotMatch(usageTexts(f), /test-12\n/);
    await f.press('Cost');
    assert.match(usageTexts(f), /test-0\n\$7\.00\n36\.8%/);
    const expand = f.renderer.root
      .findAllByType('Pressable')
      .find((node) =>
        node.findAllByType('Text').some((child) => child.props.children === 'Show all 14 models'),
      );
    await act(async () => expand.props.onPress());
    assert.match(usageTexts(f), /test-13\nUnpriced\n—/);
    await f.press('Filter');
    const selectors = () => f.renderer.root.findAllByType('SettingsSelect');
    assert.equal(selectors()[1].props.options.length, 15);
    await act(async () => selectors()[1].props.onValueChange('test-13'));
    assert.equal(f.usageRequests.at(-1).input.model, 'test-13');
    await act(async () => selectors()[0].props.onValueChange('demo'));
    assert.equal(f.usageRequests.at(-1).input.model, undefined);
    assert.equal(f.usageRequests.at(-1).input.provider, 'demo');
    await f.press('Clear filters');
    await f.press('Previous period');
    assert.equal(f.usageRequests.at(-1).input.offset, -1);
    await f.press('Week');
    assert.equal(f.usageRequests.at(-1).input.offset, 0);
    assert.equal(f.usageRequests.at(-1).input.period, 'week');
  } finally {
    await f.dispose();
  }
});

test('usage shows a single recovery action on failure and opens host setup if disconnected', async () => {
  const f = await clientFixture({
    surface: 'usage-screen',
    viewFailure: true,
    connected: false,
    usageResponse: () => ({ connected: false, rangeLabel: '', byModel: [], quotas: [] }),
  });
  try {
    assert.match(usageTexts(f), /Couldn’t load usage/);
    f.setViewFailure(false);
    await f.press('Retry');
    assert.doesNotMatch(usageTexts(f), /No usage|No quota reports/);
    await f.press('Connect to host');
    assert.equal(f.openedScreen().screenId, 'launches');
  } finally {
    await f.dispose();
  }
});

test('built-in pricing stays collapsed, searches local prices and resets on close', async () => {
  const f = await clientFixture({ surface: 'pricing' });
  const open = () =>
    act(async () =>
      f.renderer.root
        .findAllByType('SettingsAction')
        .find((node) => node.props.actionLabel === 'View')
        .props.onPress(),
    );
  const search = () => f.renderer.root.findByType('TextInput');
  try {
    assert.equal(f.renderer.root.findAllByType('FlatList').length, 0);
    await open();
    assert.equal(f.renderer.root.findByType('ModalContent').props.scrollable, false);
    assert.match(
      f.renderer.root.findByType('ExternalLink').props.href,
      /^https:\/\/github.com\/BerriAI\/litellm\/blob\/[a-f0-9]{40}\/model_prices_and_context_window\.json$/,
    );
    await act(async () => search().props.onChangeText('Codex/GPT-5.4'));
    const result = usageTexts(f);
    assert.match(result, /OpenAI\ngpt-5\.4\n/);
    assert.doesNotMatch(result, /GitHub Copilot|Anthropic/);
    await act(async () => search().props.onChangeText('definitely-not-a-model'));
    assert.match(usageTexts(f), /No matching models/);
    await act(async () => f.renderer.root.findByType('Modal').props.onOpenChange(false));
    assert.equal(f.renderer.root.findAllByType('TextInput').length, 0);
    await open();
    assert.equal(search().props.value, '');
    assert.ok(f.usageRequests.every((r) => r.name === 'usage.dashboard'));
  } finally {
    await f.dispose();
  }
});

test('pricing validates empty amounts, preserves failed edits and confirms data changes', async () => {
  const f = await clientFixture({ surface: 'pricing' });
  const action = async (label) =>
    act(async () =>
      f.renderer.root
        .findAllByType('SettingsAction')
        .find((n) => n.props.actionLabel === label)
        .props.onPress(),
    );
  const field = (label) =>
    f.renderer.root.findAllByType('TextInput').find((n) => n.props.accessibilityLabel === label);
  try {
    assert.equal(f.renderer.root.findAllByType('TextInput').length, 0);
    await action('Add');
    await act(async () => field('Model keyword').props.onChangeText('demo-model'));
    await f.press('Save');
    assert.match(usageTexts(f), /Enter all three prices/);
    assert.equal(f.usageRequests.filter((r) => r.name === 'usage.pricing.save').length, 0);
    await act(async () => {
      field('Input').props.onChangeText('1.5');
      field('Cached').props.onChangeText('0');
      field('Output').props.onChangeText('6');
    });
    f.setFail(true);
    await f.press('Save');
    assert.match(usageTexts(f), /Couldn’t save/);
    assert.equal(field('Input').props.value, '1.5');
    f.setFail(false);
    await f.press('Save');
    assert.equal(f.usageRequests.at(-1).input.rules[0].cachedInputPerMillion, 0);
    await action('Edit');
    assert.equal(field('Output').props.value, '6');
    await f.press('Cancel');
    for (const label of ['Reset', 'Clear']) {
      await action(label);
      await f.press('Cancel');
    }
    assert.equal(f.usageRequests.filter((r) => r.name === 'usage.manage').length, 0);
    await action('Copy JSON');
    assert.deepEqual(f.copied, ['{}']);
  } finally {
    await f.dispose();
  }
});

test('composer entries automatically retry agent subscription after initial startup failure', async () => {
  const pills = [];
  let listCalls = 0;
  const contribute = await evaluate('client', (name) =>
    name === '@getpaseo/plugin/client'
      ? {
          defineTranslations: (x) => ({ ...x, message: (k) => k }),
          useTranslation: () => ({ t: (k) => k, locale: 'en' }),
        }
      : name === '@getpaseo/plugin/client/ui'
        ? {}
        : name === 'react-native'
          ? {}
          : pluginRequire(name),
  );
  const cleanup = contribute({
    paseo: {
      agents: {
        ref: () => ({ address: { serverId: 's' } }),
        list: async () => {
          listCalls++;
          if (listCalls === 1) throw new Error('Host not connected yet');
          return {
            subscription: {
              subscribe: (obs) => {
                obs.snapshot({ entries: [{ agent: { id: 'a1', workspaceId: 'w1' } }] });
                return () => {};
              },
              release: async () => {},
            },
          };
        },
      },
    },
    rpc: async () => ({}),
    addAgentPanel: () => () => {},
    addSettingsScreen: () => () => {},
    addScreen: () => () => {},
    addComposerItem: () => () => {},
    addSidebarFooterItem: () => () => {},
    addWorkspaceRowBadgeItem: () => () => {},
    onNotificationOpen: () => () => {},
    addCommandCenterItem: () => () => {},
    addSlashCommand: () => () => {},
    addComposerPill: (value) => {
      pills.push(value);
      return { remove() {}, update() {} };
    },
    openPanel() {},
    openScreen() {},
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.ok(listCalls >= 2, 'Expected automatic retry after initial agents.list failure');
    assert.ok(pills.some((p) => p.id === 'schedule' && p.agentId === 'a1'));
  } finally {
    cleanup();
  }
});

test('a launch awaiting receipt recovery offers stopping retries and keeps the submitted prompt locked', async () => {
  const f = await clientFixture({
    surface: 'launch-screen',
    launches: [
      {
        id: 'recovery',
        requestId: 'r',
        serverId: 'h',
        agentId: 'a',
        workspaceId: 'w',
        workspaceName: 'Test',
        text: 'submitted',
        preview: 'submitted',
        at: Date.now() - 1000,
        revision: 2,
        status: 'scheduled',
        problem: 'connection',
        recoveryAttempts: 1,
      },
    ],
  });
  try {
    assert.ok(!buttons(f).includes('Edit'));
    assert.ok(!buttons(f).includes('Withdraw'));
    await f.press('Stop retries');
    assert.equal(f.launches[0].status, 'canceled');
  } finally {
    await f.dispose();
  }
});

test('exhausted launch cards expose a single retry without changing the prompt or IDs', async () => {
  const launch = {
    id: 'stuck',
    requestId: 'req',
    serverId: 'h',
    agentId: 'a',
    workspaceId: 'w',
    workspaceName: 'Test',
    text: 'submitted',
    preview: 'submitted',
    at: Date.now() - 60000,
    revision: 11,
    status: 'unknown',
    problem: 'unconfirmed',
    recoveryAttempts: 3,
  };
  for (const compact of [false, true]) {
    const f = await clientFixture({
      surface: 'launch-screen',
      compact,
      dark: compact,
      launches: [launch],
    });
    try {
      assert.ok(buttons(f).includes('Check result'));
      assert.ok(!buttons(f).includes('Check and retry once'), 'no retry on a different host');
      await f.reopen('launch-screen', 'h');
      assert.ok(buttons(f).includes('Stop checking'));
      assert.ok(!buttons(f).includes('Edit'));
      await f.press('Check and retry once');
      assert.deepEqual(JSON.parse(JSON.stringify(f.mutations)), [
        { id: 'stuck', revision: 11, action: 'retry' },
      ]);
      assert.ok(!buttons(f).includes('Check and retry once'));
      assert.ok(!buttons(f).includes('Edit'));
    } finally {
      await f.dispose();
    }
  }
});

test('an earlier slash reply cannot erase the retry ID of a newer unconfirmed request', async () => {
  const f = await clientFixture();
  try {
    const ids = [];
    const invoke = (args, send) =>
      f.slash.get('evo-send').onSubmit({
        args,
        agent: { id: 'a' },
        paseo: { agents: { ref: () => ({ address: { serverId: 'h' } }) } },
        openPanel: () => {},
        rpc: (_contract, input) => {
          ids.push(input.requestId);
          return send();
        },
      });
    let done;
    const first = invoke(
      'idle -- first',
      () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    );
    await assert.rejects(
      invoke('idle -- second', async () => {
        throw new Error('lost response');
      }),
      /lost response/,
    );
    done();
    await first;
    await invoke('idle -- second', async () => ({ id: 'second' }));
    assert.notEqual(ids[0], ids[1]);
    assert.equal(ids[1], ids[2]);
  } finally {
    await f.dispose();
  }
});

test('new-workspace composer exposes Schedule start even before typing and carries project/worktree setup to LaunchForm', async () => {
  const composer = {
    context: 'new-workspace',
    prompt: '',
    agent: {
      provider: 'codex',
      model: 'gpt-5.4',
      mode: 'full-access',
      thinking: 'high',
      options: { fast_mode: true },
      metadata: { 'source.tag': 'nw' },
    },
  };
  const newWorkspace = {
    host: { id: 'h', label: 'Host' },
    project: { id: 'proj-1', name: 'Paseo Plugins' },
    isolation: 'worktree',
    baseRef: { type: 'branch', name: 'refs/remotes/origin/main' },
    branch: 'feat/scheduled-session',
    metadata: { 'issues.id': 'ENG-77' },
  };
  const projects = [
    {
      projectId: 'proj-1',
      projectDisplayName: 'Paseo Plugins',
      projectRootPath: '/repo/paseo-plugins',
      projectKind: 'git',
    },
    {
      projectId: 'proj-2',
      projectDisplayName: 'Scratch',
      projectRootPath: '/tmp/scratch',
      projectKind: 'directory',
    },
  ];
  const f = await clientFixture({
    surface: 'new-workspace-composer',
    composer,
    newWorkspace,
    projects,
    locale: 'zh-CN',
  });
  try {
    const action = f.renderer.root.findByType('Action');
    assert.equal(action.props.disabled, false);
    assert.equal(action.props.title, '定时开始');
    await act(async () => action.props.onPress());
    await f.reopen('launch-screen', 'h');
    const select = f.renderer.root.findByType('SettingsSelect');
    assert.equal(select.props.value, 'proj-1');
    const messageInput = f.renderer.root
      .findAllByType('TextInput')
      .find((n) => n.props.accessibilityLabel === '首条消息');
    assert.ok(messageInput);
    assert.equal(messageInput.props.value, '');
    await act(async () => messageInput.props.onChangeText('明早帮我跑完回归并总结'));
    const branchInput = f.renderer.root
      .findAllByType('TextInput')
      .find((n) => n.props.accessibilityLabel === '新分支名称');
    assert.equal(branchInput.props.value, 'feat/scheduled-session');
    await f.press('确认定时开始');
    assert.equal(f.launchRequests.length, 1);
    const submitted = f.launchRequests[0];
    assert.equal(submitted.text, '明早帮我跑完回归并总结');
    assert.deepEqual(submitted.newWorkspace, {
      projectId: 'proj-1',
      projectName: 'Paseo Plugins',
      rootPath: '/repo/paseo-plugins',
      isolation: 'worktree',
      baseRef: { type: 'branch', name: 'refs/remotes/origin/main' },
      branch: 'feat/scheduled-session',
      metadata: { 'issues.id': 'ENG-77' },
    });
    assert.deepEqual(submitted.config, composer.agent);
    assert.ok(submitted.at > Date.now());
  } finally {
    await f.dispose();
  }
});

test('ScheduleLaunch stays hidden on running agent composers and LaunchCard shows new-workspace details', async () => {
  const f = await clientFixture({
    surface: 'launch-composer',
    composer: {
      context: 'agent',
      prompt: 'hi',
      agent: { provider: 'codex', model: null, mode: null, thinking: null, options: {} },
    },
    launches: [
      {
        id: '62de1179-bdde-486f-b05b-919578ce58a5',
        requestId: 'req-nw',
        serverId: 'h',
        agentId: '240bd302-dc49-4475-869c-13380fa75790',
        workspaceId: 'wks_0123456789abcdef',
        workspaceName: 'Paseo Plugins',
        newWorkspace: {
          projectId: 'proj-1',
          projectName: 'Paseo Plugins',
          rootPath: '/repo/paseo-plugins',
          isolation: 'worktree',
          baseRef: { type: 'branch', name: 'refs/remotes/origin/main' },
          branch: 'feat/auto',
          metadata: {},
        },
        at: Date.now() + 3_600_000,
        revision: 0,
        status: 'scheduled',
        problem: null,
        preview: 'Start overnight task',
      },
    ],
    locale: 'zh-CN',
  });
  try {
    assert.equal(f.renderer.root.findAllByType('Action').length, 0);
    await f.reopen('launch-screen', 'h');
    const texts = f.renderer.root
      .findAllByType('Text')
      .map((node) => node.props.children)
      .filter((v) => typeof v === 'string');
    assert.ok(texts.some((t) => t.includes('新建工作区 · Worktree · feat/auto')));
  } finally {
    await f.dispose();
  }
});
test('local Claude usage verification is off by default and requires a settings action', async () => {
  const f = await clientFixture({ surface: 'pricing' });
  try {
    const label = 'Verify local Claude usage';
    const toggle = () => setting(f, 'SettingsSwitch', label);
    assert.equal(toggle().value, false);
    assert.ok(!f.usageRequests.some((x) => x.name === 'usage.verification'));
    await toggleRule(f, label, true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    assert.equal(toggle().value, true);
    await toggleRule(f, label, false);
    assert.deepEqual(
      f.usageRequests.filter((x) => x.name === 'usage.verification').map((x) => x.input.enabled),
      [true, false],
    );
  } finally {
    await f.dispose();
  }
});

test('pending models appear before the first result and do not fabricate a zero-usage period', async () => {
  const f = await clientFixture({
    surface: 'usage-screen',
    compact: true,
    usageResponse: () => ({
      connected: true,
      byModel: [],
      pendingModels: ['claude-fable-5-2'],
      quotas: [],
      rangeLabel: 'Today',
    }),
  });
  try {
    assert.match(usageTexts(f), /claude-fable-5-2.*In progress/);
    assert.doesNotMatch(usageTexts(f), /No usage in this period/);
    await f.setLocale('zh-CN');
    assert.match(usageTexts(f), /回合结束后结算用量/);
  } finally {
    await f.dispose();
  }
});

test('incomplete cache data shows known counts and partial estimates without a false hit rate', async () => {
  const summary = {
    incompleteCache: true,
    partialCost: true,
    cacheHitRate: null,
    cacheWriteTokens: 10,
    uncachedInputTokens: 10,
    cachedInputTokens: 80,
    outputTokens: 20,
    totalTokens: 120,
    costUsd: 3,
    reportedCostUsd: 2,
    turns: 2,
    activeProviders: 1,
    activeModels: 1,
  };
  const f = await clientFixture({
    surface: 'usage-screen',
    compact: true,
    usageResponse: () => ({
      connected: true,
      rangeLabel: 'Today',
      summary,
      series: [],
      byModel: [{ ...summary, model: 'claude-fable-5-2', provider: 'claude' }],
      quotas: [],
      availableProviders: ['claude'],
      availableModels: ['claude-fable-5-2'],
    }),
  });
  try {
    assert.match(
      usageTexts(f),
      /Known tokens\n120\nPartial est. cost\n\$3\.00\+\nCache hit rate\n—/,
    );
    const expand = f.renderer.root
      .findAllByType('Pressable')
      .find((node) =>
        node.findAllByType('Text').some((child) => child.props.children === 'Known tokens'),
      );
    await act(async () => expand.props.onPress());
    assert.match(usageTexts(f), /Cache writes\nAt least 10/);
    await f.setLocale('zh-CN');
    assert.match(usageTexts(f), /缺少部分缓存写入量/);
  } finally {
    await f.dispose();
  }
});

test('compact mobile queue and launch editors pin Save outside ScrollView and bound multiline height', async () => {
  const longMessage = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行待发送队列消息`).join(
    '\n',
  );
  const f = await clientFixture({
    compact: true,
    dark: true,
    locale: 'zh-CN',
    launches: [
      {
        id: 'launch-compact-1',
        requestId: 'req-compact-1',
        serverId: 'h',
        agentId: 'a',
        workspaceId: 'workspace',
        workspaceName: 'Paseo Plugins',
        text: longMessage,
        preview: longMessage,
        at: Date.now() + 3_600_000,
        revision: 0,
        status: 'scheduled',
        problem: null,
      },
    ],
  });
  try {
    const msgInput = () =>
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === '消息内容');
    await act(async () => msgInput().props.onChangeText(longMessage));
    await f.press('安排发送');

    await f.press('编辑');
    assert.equal(msgInput().props.value, longMessage);
    assert.ok(
      (msgInput().props.style?.maxHeight ?? Infinity) <= 120,
      'Compact message editor bounds multiline TextInput height',
    );

    const checkPinnedEditFooter = (surfaceLabel) => {
      const scrollViews = f.renderer.root.findAllByType('ScrollView');
      assert.equal(scrollViews.length, 1, `${surfaceLabel} renders a single vertical ScrollView`);
      const insideScrollLabels = scrollViews[0]
        .findAllByType('Pressable')
        .map((n) => n.props.accessibilityLabel);
      assert.ok(
        !insideScrollLabels.includes('保存修改'),
        `${surfaceLabel} pins Save changes outside ScrollView`,
      );
      assert.ok(
        !insideScrollLabels.includes('放弃编辑'),
        `${surfaceLabel} pins Discard edit outside ScrollView`,
      );
      const saveBtn = f.renderer.root
        .findAllByType('Pressable')
        .find((n) => n.props.accessibilityLabel === '保存修改');
      const discardBtn = f.renderer.root
        .findAllByType('Pressable')
        .find((n) => n.props.accessibilityLabel === '放弃编辑');
      assert.ok(saveBtn && discardBtn, `${surfaceLabel} renders both Save and Discard actions`);
      const saveStyle = saveBtn.props.style({ pressed: false });
      assert.equal(
        saveStyle.flex,
        1,
        `${surfaceLabel} Save button grows beside Discard on compact`,
      );
      assert.equal(
        saveStyle.width,
        undefined,
        `${surfaceLabel} Save button does not wrap fullWidth`,
      );
      for (const text of f.renderer.root.findAllByType('Text')) {
        assert.ok(text.props.style?.color, `${surfaceLabel} text uses theme color`);
      }
    };

    checkPinnedEditFooter('Compact popover');

    const preset10 = f.renderer.root
      .findAllByType('Pressable')
      .find((n) => n.props.accessibilityLabel === '10 分钟后');
    assert.equal(preset10.findByType('Text').props.children, '10分');

    await act(async () =>
      f.renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === '日期')
        .props.onChangeText('2000-01-01'),
    );
    await f.press('保存修改');
    const scrollTexts = f.renderer.root
      .findByType('ScrollView')
      .findAllByType('Text')
      .map((n) => n.props.children);
    assert.ok(
      !scrollTexts.includes('请选择一年内的未来时间'),
      'Validation error renders in pinned footer rather than scrolling off-screen',
    );
    assert.ok(
      f.renderer.root
        .findAllByType('Text')
        .some((n) => n.props.children === '请选择一年内的未来时间'),
    );

    await f.reopen('panel');
    await f.press('继续编辑');
    checkPinnedEditFooter('Compact panel');
    await f.press('10 分钟后');
    await f.press('保存修改');
    assert.equal(f.state.jobs[0].status, 'queued');

    await f.reopen('launch-screen', 'h');
    await f.press('编辑');
    const modalContent = f.renderer.root.findByType('ModalContent');
    assert.equal(modalContent.props.scrollable, false);
    const modalScroll = modalContent.findByType('ScrollView');
    assert.ok(
      !modalScroll
        .findAllByType('Pressable')
        .some((n) => n.props.accessibilityLabel === '保存修改'),
      'Compact launch edit modal pins Save changes outside ScrollView',
    );
    await f.press('保存修改');
    assert.equal(f.launches[0].revision, 1);
  } finally {
    await f.dispose();
  }
});

test('LaunchScreen hides Paseo-archived sessions, segments recent history by time, folds older items, and archives/deletes history', async () => {
  const now = Date.now();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const todayTs = Math.max(todayStart.getTime(), now - 600_000);
  const yesterdayTs = todayStart.getTime() - 4 * 3_600_000;
  const threeDaysAgoTs = todayStart.getTime() - 3 * 86_400_000;
  const twentyDaysAgoTs = todayStart.getTime() - 20 * 86_400_000;
  const fiftyDaysAgoTs = todayStart.getTime() - 50 * 86_400_000;

  const mkLaunch = (id, overrides) => ({
    id,
    requestId: `req-${id}`,
    serverId: 'h',
    agentId: `agent-${id}`,
    workspaceId: 'workspace',
    workspaceName: `WS-${id}`,
    text: `Prompt ${id}`,
    preview: `Prompt ${id}`,
    at: now,
    revision: 0,
    status: 'started',
    problem: null,
    ...overrides,
  });

  const f = await clientFixture({
    surface: 'launch-screen',
    locale: 'zh-CN',
    compact: true,
    launches: [
      mkLaunch('upcoming', {
        status: 'scheduled',
        at: now + 2 * 3_600_000,
        preview: '即将执行的任务',
      }),
      mkLaunch('today-1', {
        at: todayTs,
        startedAt: todayTs,
        preview: '今天启动的任务',
      }),
      mkLaunch('yesterday-1', {
        at: yesterdayTs,
        startedAt: yesterdayTs,
        preview: '昨天启动的任务',
      }),
      mkLaunch('week-1', {
        at: threeDaysAgoTs,
        startedAt: threeDaysAgoTs,
        preview: '本周早些启动的任务',
      }),
      mkLaunch('old-1', {
        at: twentyDaysAgoTs,
        startedAt: twentyDaysAgoTs,
        preview: '二十天前的旧任务',
      }),
      mkLaunch('old-2', {
        at: fiftyDaysAgoTs,
        startedAt: fiftyDaysAgoTs,
        preview: '五十天前的旧任务',
      }),
      mkLaunch('paseo-archived', {
        at: now - 300_000,
        startedAt: now - 300_000,
        sessionArchived: true,
        preview: '已在 Paseo 归档的会话不应出现',
      }),
    ],
  });

  const visibleTexts = () =>
    f.renderer.root
      .findAllByType('Text')
      .map((n) => n.props.children)
      .filter((v) => typeof v === 'string');

  try {
    await f.reopen('launch-screen', 'h');
    for (const text of f.renderer.root.findAllByType('Text')) {
      assert.ok(text.props.style?.color, 'Every LaunchScreen text uses theme color');
    }

    const initialTexts = visibleTexts();
    // 1. Paseo-archived conversations never appear in the list.
    assert.ok(!initialTexts.includes('已在 Paseo 归档的会话不应出现'));

    // 2. Active & recent 7-day history are segmented by time headers; >7d items stay folded.
    assert.ok(initialTexts.includes('待启动'));
    assert.ok(initialTexts.includes('今天'));
    assert.ok(initialTexts.includes('昨天'));
    assert.ok(initialTexts.includes('最近 7 天'));
    assert.ok(initialTexts.includes('即将执行的任务'));
    assert.ok(initialTexts.includes('今天启动的任务'));
    assert.ok(initialTexts.includes('昨天启动的任务'));
    assert.ok(initialTexts.includes('本周早些启动的任务'));
    assert.ok(
      !initialTexts.includes('二十天前的旧任务') && !initialTexts.includes('五十天前的旧任务'),
      'Older items >7 days ago are folded out of the primary list',
    );
    assert.ok(initialTexts.includes('更早 (2)'));

    // 3. Archive today's started item -> moves into collapsed 已归档 (1) section.
    const archiveButtons = () =>
      f.renderer.root
        .findAllByType('Pressable')
        .filter((n) => n.props.accessibilityLabel === '归档');
    await act(async () => archiveButtons()[0].props.onPress());
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    assert.ok(!visibleTexts().includes('今天启动的任务'));
    assert.ok(visibleTexts().includes('已归档 (1)'));

    // 4. Expand 已归档 (1) -> verify Unarchive & single-item Delete.
    await f.press('展开已归档记录');
    assert.ok(visibleTexts().includes('今天启动的任务'));
    await f.press('取消归档');
    assert.ok(visibleTexts().includes('今天启动的任务'));
    assert.ok(!visibleTexts().includes('已归档 (1)'));

    // Delete today's started item directly.
    const deleteButtons = () =>
      f.renderer.root
        .findAllByType('Pressable')
        .filter((n) => n.props.accessibilityLabel === '删除');
    await act(async () => deleteButtons()[0].props.onPress());
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    assert.ok(!visibleTexts().includes('今天启动的任务'));
    assert.ok(!f.launches.some((l) => l.id === 'today-1'));

    // 5. Expand 更早 (2) -> items appear grouped by month, then Archive all moves them to 已归档 (2) and batch Clear deletes them.
    await f.press('展开更早记录');
    assert.ok(visibleTexts().includes('二十天前的旧任务'));
    assert.ok(visibleTexts().includes('五十天前的旧任务'));
    await f.press('全部归档');
    assert.ok(!visibleTexts().includes('更早 (2)'));
    assert.ok(visibleTexts().includes('已归档 (2)'));

    await f.press('展开已归档记录');
    await f.press('清空已归档');
    assert.ok(visibleTexts().some((t) => t.includes('确认删除 2 条记录？')));
    f.launches.push(mkLaunch('another-device', { archivedAt: now }));
    await f.refreshLaunches();
    assert.ok(visibleTexts().includes('已归档 (3)'));
    assert.ok(
      visibleTexts().includes('确认删除 2 条记录？'),
      'confirmation keeps its original targets',
    );
    await f.press('确认删除');
    assert.ok(!f.launches.some((l) => l.id === 'old-1' || l.id === 'old-2'));
    assert.ok(f.launches.some((l) => l.id === 'another-device'));
  } finally {
    await f.dispose();
  }
});
