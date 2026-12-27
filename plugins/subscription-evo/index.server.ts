import type { PluginServerContext, PluginSettingsState } from '@getpaseo/plugin/server';
import { join } from 'node:path';
import * as rpc from './shared/contracts';
import { freshState } from './shared/model';
import { connectionRetryDelay, inspectBinding, LocalBridge } from './server/bridge';
import { Store } from './server/store';
import { Engine } from './server/engine';
import type { Notifier } from './server/usage';
import { TelemetryStore } from './server/telemetry-store';
import { TelemetryCollector } from './server/telemetry';
import { buildUsageDashboard, buildUsageSummary } from './shared/calibration';
import { freshTelemetryState } from './shared/usage-model';

type ConnectionSettings = PluginSettingsState<typeof rpc.connection.schema>;
type Binding = { home: string; serverId: string };
type StartupFailure = { fatal: false } | { fatal: true; code: string; message: string };

function classifyBindingError(cause: unknown): StartupFailure {
  const message = cause instanceof Error ? cause.message : '';
  if (message === 'Wrong daemon' || message === 'Daemon identity mismatch') {
    return {
      fatal: true,
      code: 'wrong-daemon',
      message: 'The configured Paseo home belongs to a different host.',
    };
  }
  if (
    message === 'Only the selected local daemon is supported' ||
    message === 'Unsafe local owner endpoint' ||
    message === 'Unsafe local credential file'
  ) {
    return { fatal: true, code: 'unsafe-home', message };
  }
  if (
    message === 'Daemon does not advertise durable agent request receipts' ||
    message === 'Daemon permission ceiling not confirmed'
  ) {
    return { fatal: true, code: 'daemon-incompatible', message };
  }
  return { fatal: false };
}

function classifyStoreError(cause: unknown): StartupFailure {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ELOCKED') {
    return { fatal: false };
  }
  return {
    fatal: true,
    code: 'storage-corrupt',
    message: 'Queue storage could not be opened.',
  };
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(rpc.connection);
  const notifier: Notifier | undefined = server.notifications?.send
    ? {
        notify(input) {
          void server.notifications.send(input).catch(() => {});
        },
      }
    : undefined;
  let engine: Engine | null = null;
  let telemetry: TelemetryCollector | null = null;
  let connectionStatus: rpc.ConnectionStatus = 'connecting';
  let error: string | null = null;
  let errorCode: string | null = null;
  let home = '';
  let target: Binding | null = null;
  let autoBound: Binding | null = null;
  let hasEverConnected = false;
  let closed = false;
  let generation = 0;
  let retryAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let configuration: Promise<void> = Promise.resolve();

  const clearRetry = () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const isCurrent = (token: number) => !closed && token === generation;

  // Only the startup loop owns retries. Reads from the app must never shorten the backoff.
  const failed = (token: number, failure: StartupFailure, state?: ConnectionSettings) => {
    if (!isCurrent(token)) return;
    clearRetry();
    if (failure.fatal) {
      connectionStatus = 'error';
      errorCode = failure.code;
      error = failure.message;
      return;
    }
    const delay = connectionRetryDelay(retryAttempt++);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      scheduleAttempt(token, state);
    }, delay);
    retryTimer.unref?.();
  };

  const scheduleAttempt = (token: number, state?: ConnectionSettings) => {
    configuration = configuration.then(async () => {
      if (!isCurrent(token) || engine) return;
      if (!state) {
        try {
          state = await settings.read();
        } catch {
          failed(token, { fatal: false });
          return;
        }
        if (!isCurrent(token)) return;
      }
      if (
        state.status !== 'ready' ||
        Boolean(state.values.home) !== Boolean(state.values.serverId)
      ) {
        failed(token, {
          fatal: true,
          code: 'settings-invalid',
          message: 'Connection settings are invalid',
        });
        return;
      }

      // Paseo launches the plugin in its daemon's environment. Never fall through to
      // a second home if that daemon is still starting or an explicit binding fails.
      const saved = state.values.home ? state.values : null;
      const requested = saved ?? autoBound;
      let bridge: LocalBridge;
      try {
        bridge = await LocalBridge.open(
          requested?.home ?? (process.env.PASEO_HOME || '~/.paseo'),
          requested?.serverId ?? null,
        );
      } catch (cause) {
        failed(token, classifyBindingError(cause), state);
        return;
      }
      if (!isCurrent(token)) {
        await bridge.close();
        return;
      }
      target = saved ?? { home: bridge.home, serverId: bridge.serverId };
      autoBound = saved ? null : target;
      const directory = join(bridge.home, 'subscription-evo');
      const store = new Store(directory);
      const telemetryStore = new TelemetryStore(directory);
      try {
        await store.open();
        if (isCurrent(token)) await telemetryStore.open();
        if (!isCurrent(token)) {
          await Promise.all([telemetryStore.close(), store.close(), bridge.close()]);
          return;
        }
        home = bridge.home;
        engine = new Engine(store, bridge, Date.now, Math.random, notifier);
        telemetry = new TelemetryCollector(telemetryStore, bridge);
        bridge.setUsageSink((entries, agentId) => {
          telemetry?.ingestUsageReports(entries, agentId);
        });
        bridge.setAgentPresenceSink((event) => {
          if (event.kind === 'upsert') {
            if (event.agent.archivedAt) engine?.launches.markAgentArchived(event.agent.id);
            else engine?.launches.markAgentActive(event.agent.id);
          } else {
            engine?.launches.invalidateAgentArchiveCache(event.agentId);
          }
        });
        telemetry.start();
        engine.start();
        hasEverConnected = true;
        connectionStatus = 'connected';
        retryAttempt = 0;
      } catch (cause) {
        await (telemetry ? telemetry.stop() : telemetryStore.close());
        telemetry = null;
        if (engine) await engine.stop();
        else await Promise.all([store.close(), bridge.close()]);
        engine = null;
        failed(token, classifyStoreError(cause), state);
      }
    });
    return configuration;
  };

  const configure = (state: ConnectionSettings) => {
    if (closed) return;
    if (
      state.status === 'ready' &&
      state.values.home &&
      state.values.serverId &&
      engine &&
      !engine.store.fault &&
      target?.serverId === state.values.serverId &&
      (target.home === state.values.home || home === state.values.home)
    ) {
      // The UI persisted our auto-detected binding. Keep the current scheduler and lock.
      autoBound = null;
      target = state.values;
      return configuration;
    }
    const token = ++generation;
    clearRetry();
    const old = engine;
    const oldTelemetry = telemetry;
    old?.fence();
    old?.launches.stop();
    engine = null;
    telemetry = null;
    target = null;
    autoBound = null;
    home = '';
    error = null;
    errorCode = null;
    retryAttempt = 0;
    connectionStatus = hasEverConnected ? 'reconnecting' : 'connecting';
    configuration = configuration.then(async () => {
      await oldTelemetry?.stop();
      await old?.stop();
    });
    return scheduleAttempt(token, state);
  };

  const statusSnapshot = () => {
    if (engine && !engine.store.fault) {
      if (engine.reconnecting || engine.bridge.readerDisconnected) {
        return {
          connected: true,
          connectionStatus: 'reconnecting' as const,
          error: null,
          errorCode: null,
          home,
          autoDetected: autoBound,
        };
      }
      return {
        connected: true,
        connectionStatus: 'connected' as const,
        error: engine.error,
        errorCode: engine.errorCode,
        home,
        autoDetected: autoBound,
      };
    }
    if (engine?.store.fault) {
      return {
        connected: false,
        connectionStatus: 'error' as const,
        error: engine.store.fault,
        errorCode: 'storage-fault',
        home,
        autoDetected: null,
      };
    }
    return {
      connected: false,
      connectionStatus,
      error,
      errorCode,
      home,
      autoDetected: null,
    };
  };

  const unsubscribe = settings.subscribe(configure);
  if (generation === 0) scheduleAttempt(generation);

  const requireEngine = async () => {
    await configuration;
    if (!engine || closed) {
      if (connectionStatus === 'connecting' || connectionStatus === 'reconnecting') {
        throw new Error('Connecting to host. Try again shortly.');
      }
      throw new Error(error ?? 'Connect SubscriptionEvo to this host first');
    }
    return engine;
  };

  server.handle(rpc.inspectConnection, async (input, { paseo }) => {
    const agent = paseo.agents.ref(input.agentId);
    await agent.refresh();
    const binding = await inspectBinding(input.home);
    if (binding.serverId !== agent.address.serverId)
      throw new Error('The directory belongs to a different host');
    return binding;
  });
  server.handle(rpc.view, async ({ agentId }) => {
    await configuration;
    const status = statusSnapshot();
    return {
      state: engine?.snapshot(agentId) ?? freshState(),
      ...status,
      now: Date.now(),
    };
  });
  server.handle(rpc.counts, async () => {
    await configuration;
    const counts: Record<string, number> = Object.create(null);
    for (const job of engine?.store.state.jobs ?? []) {
      if (['queued', 'dispatching', 'unknown'].includes(job.status))
        counts[job.agentId] = (counts[job.agentId] ?? 0) + 1;
    }
    return counts;
  });
  server.handle(rpc.launchList, async () => {
    await configuration;
    const status = statusSnapshot();
    return {
      launches: engine ? await engine.launches.listSummaries() : [],
      connected: status.connected,
      connectionStatus: status.connectionStatus,
      error: status.error,
      errorCode: status.errorCode,
      autoDetected: status.autoDetected,
      now: Date.now(),
    };
  });
  server.handle(rpc.launchCounts, async () => {
    await configuration;
    const counts: Record<string, { count: number; needsReview: boolean }> = Object.create(null);
    for (const launch of engine?.store.state.launches ?? []) {
      if (launch.status === 'started' || launch.status === 'canceled') continue;
      const count = (counts[launch.workspaceId] ??= { count: 0, needsReview: false });
      count.count++;
      count.needsReview ||=
        (Boolean(launch.problem) && launch.problem !== 'connection') || launch.status === 'paused';
    }
    return counts;
  });
  server.handle(rpc.launchRead, async ({ id }) => {
    const launch = (await requireEngine()).store.state.launches.find((item) => item.id === id);
    if (!launch) throw new Error('Scheduled conversation unavailable');
    return launch;
  });
  server.handle(rpc.launchConnect, async ({ home }, { paseo }) => {
    const binding = await inspectBinding(home);
    if (binding.serverId !== (await paseo.hosts.list()).self.serverId)
      throw new Error('The directory belongs to a different host');
    return binding;
  });
  server.handle(rpc.launchSubmit, async (input) => (await requireEngine()).launches.submit(input));
  server.handle(rpc.launchEdit, async (input) => (await requireEngine()).launches.edit(input));
  server.handle(rpc.launchHistory, async (input) =>
    (await requireEngine()).launches.manageHistory(input),
  );
  server.handle(rpc.add, async (input) => (await requireEngine()).add(input));
  server.handle(rpc.submit, async (input) => (await requireEngine()).submit(input));
  server.handle(rpc.edit, async (input) => (await requireEngine()).edit(input));
  server.handle(rpc.revise, async (input) => (await requireEngine()).revise(input));
  server.handle(rpc.policy, async (input) => (await requireEngine()).save(input));
  server.handle(rpc.usageDashboard, async (input) => {
    await configuration;
    const status = statusSnapshot();
    if (!telemetry) {
      return buildUsageDashboard(
        freshTelemetryState(),
        {
          connected: false,
          period: input.period,
          offset: input.offset,
          provider: input.provider,
          model: input.model,
          tzOffsetMinutes: input.tzOffsetMinutes,
        },
        Date.now(),
      );
    }
    if (status.connected) {
      await telemetry.syncCachedQuota();
    }
    return telemetry.dashboard(status.connected, {
      period: input.period,
      offset: input.offset,
      provider: input.provider,
      model: input.model,
      tzOffsetMinutes: input.tzOffsetMinutes,
    });
  });
  server.handle(rpc.usageSummary, async (input) => {
    await configuration;
    const status = statusSnapshot();
    if (!telemetry) {
      return buildUsageSummary(freshTelemetryState(), false, Date.now(), input.tzOffsetMinutes);
    }
    return telemetry.summary(status.connected, input.tzOffsetMinutes);
  });
  server.handle(rpc.usagePricingSave, async (input) => {
    await requireEngine();
    if (!telemetry) throw new Error('Telemetry store unavailable');
    const rules = await telemetry.savePricing(input.rules);
    return { ok: true, rules };
  });
  server.handle(rpc.usageVerification, async ({ enabled }) => {
    await requireEngine();
    if (!telemetry) throw new Error('Telemetry store unavailable');
    await telemetry.store.mutateAndFlush((state) => {
      state.verifyClaudeUsage = enabled;
    });
    return { enabled };
  });
  server.handle(rpc.usageManage, async (input) => {
    await requireEngine();
    if (!telemetry) throw new Error('Telemetry store unavailable');
    return telemetry.manage(input.action);
  });
  const guard = async (operation: () => Promise<unknown> | undefined) => {
    try {
      await operation();
    } catch {
      if (engine?.store.fault) {
        engine.error = engine.store.fault;
        engine.errorCode = 'storage-fault';
      }
    }
  };
  const remove = [
    server.addHook('agent.turn.before', async ({ agent }) => {
      engine?.fence(agent.id);
      void telemetry?.onTurnBefore(agent.id).catch(() => {});
    }),
    server.addHook('agent.turn.after', async (event) => {
      void telemetry?.onTurnAfter(event.agent.id, event.turnId).catch(() => {});
      await guard(() => engine?.ended(event));
    }),
    server.addHook('agent.permission.before', ({ agent }) =>
      guard(() => engine?.pauseAgent(agent.id, 'permission-requested')),
    ),
    server.addHook('agent.permission.after', async ({ agent }) => {
      engine?.wakeAgent(agent.id);
    }),
    server.addHook('agent.archive.after', ({ agent }) => {
      if (agent?.id) {
        telemetry?.onAgentInactive(agent.id);
        engine?.launches.markAgentArchived(agent.id);
      }
      return guard(() => (agent?.id ? engine?.pauseAgent(agent.id, 'archived') : undefined));
    }),
    server.addHook('workspace.archive.after', async ({ workspace }) => {
      if (workspace?.id) {
        engine?.launches.markWorkspaceArchived(workspace.id);
      }
    }),
    server.addHook('agent.close.after', ({ agent }) => {
      telemetry?.onAgentInactive(agent.id);
      return guard(() => engine?.pauseAgent(agent.id, 'session-closed'));
    }),
  ];
  return async () => {
    closed = true;
    generation++;
    clearRetry();
    unsubscribe();
    remove.forEach((off) => off());
    engine?.fence();
    await configuration.catch(() => {});
    await telemetry?.stop();
    telemetry = null;
    await engine?.stop();
    engine = null;
  };
}
