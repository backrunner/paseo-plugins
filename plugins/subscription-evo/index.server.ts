import type {
  PluginHandlerContext,
  PluginServerContext,
  PluginSettingsState,
} from '@getpaseo/plugin/server';
import { join } from 'node:path';
import * as rpc from './shared/contracts';
import { freshState, LaunchSummary } from './shared/model';
import { inspectBinding, LocalBridge } from './server/bridge';
import { Store } from './server/store';
import { Engine } from './server/engine';
import type { Notifier } from './server/usage';
import { TelemetryStore } from './server/telemetry-store';
import { TelemetryCollector } from './server/telemetry';
import { buildUsageDashboard, buildUsageSummary } from './shared/calibration';
import { freshTelemetryState } from './shared/usage-model';

type StartupFailure = { fatal: boolean; code: string; message: string };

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
  return { fatal: false, code: 'connection', message };
}

function classifyStoreError(cause: unknown): StartupFailure {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ELOCKED') {
    return { fatal: false, code: 'storage-lock', message: 'Queue storage lock is busy.' };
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
  let target: { home: string; serverId: string } | null = null;
  let autoBound: { home: string; serverId: string } | null = null;
  let hasEverConnected = false;
  let closed = false;
  let generation = 0;
  let retryAttempt = 0;
  let lastAttemptAt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let configuration: Promise<void> = Promise.resolve();
  let autoProbing: Promise<void> | null = null;
  let lastAutoProbeAt = 0;

  const clearRetry = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleAttempt = (token: number) => {
    configuration = configuration
      .catch(() => {})
      .then(async () => {
        if (closed || token !== generation || !target || engine) return;
        lastAttemptAt = Date.now();
        let binding: { home: string; serverId: string };
        try {
          binding = await inspectBinding(target.home);
          if (binding.serverId !== target.serverId) throw new Error('Wrong daemon');
        } catch (cause) {
          if (closed || token !== generation) return;
          const failure = classifyBindingError(cause);
          if (failure.fatal) {
            connectionStatus = 'error';
            errorCode = failure.code;
            error = failure.message;
            clearRetry();
            return;
          }
          connectionStatus = hasEverConnected ? 'reconnecting' : 'connecting';
          error = null;
          errorCode = null;
          retryAttempt++;
          const delay = Math.min(15_000, 1000 * 2 ** Math.min(retryAttempt - 1, 4));
          clearRetry();
          retryTimer = setTimeout(() => {
            retryTimer = null;
            scheduleAttempt(token);
          }, delay);
          retryTimer.unref?.();
          return;
        }
        if (closed || token !== generation) return;
        let store: Store | null = null;
        try {
          store = new Store(join(binding.home, 'subscription-evo'));
          await store.open();
          if (closed || token !== generation) {
            await store.close();
            return;
          }
          home = binding.home;
          const bridge = new LocalBridge(home, binding.serverId);
          engine = new Engine(store, bridge, Date.now, Math.random, notifier);
          engine.start();
          const telemetryStore = new TelemetryStore(join(binding.home, 'subscription-evo'));
          await telemetryStore.open();
          if (closed || token !== generation) {
            await telemetryStore.close();
            return;
          }
          telemetry = new TelemetryCollector(telemetryStore, bridge);
          bridge.setUsageSink((entries) => {
            telemetry?.ingestUsageReports(entries);
          });
          telemetry.start();
          hasEverConnected = true;
          connectionStatus = 'connected';
          error = null;
          errorCode = null;
          retryAttempt = 0;
          clearRetry();
        } catch (cause) {
          await store?.close();
          if (closed || token !== generation) return;
          const failure = classifyStoreError(cause);
          if (failure.fatal) {
            connectionStatus = 'error';
            errorCode = failure.code;
            error = failure.message;
            clearRetry();
            return;
          }
          connectionStatus = hasEverConnected ? 'reconnecting' : 'connecting';
          error = null;
          errorCode = null;
          retryAttempt++;
          const delay = Math.min(15_000, 1000 * 2 ** Math.min(retryAttempt - 1, 4));
          clearRetry();
          retryTimer = setTimeout(() => {
            retryTimer = null;
            scheduleAttempt(token);
          }, delay);
          retryTimer.unref?.();
        }
      });
    return configuration;
  };

  const configure = (state: PluginSettingsState<typeof rpc.connection.schema>) => {
    if (
      state.status === 'ready' &&
      state.values.home &&
      state.values.serverId &&
      engine &&
      !engine.store.fault &&
      target?.serverId === state.values.serverId &&
      (target.home === state.values.home || home === state.values.home)
    ) {
      autoBound = null;
      target = { home: state.values.home, serverId: state.values.serverId };
      return configuration;
    }
    const token = ++generation;
    clearRetry();
    engine?.fence();
    engine?.launches.stop();
    configuration = configuration
      .catch(() => {})
      .then(async () => {
        const old = engine;
        const oldTelemetry = telemetry;
        engine = null;
        telemetry = null;
        await oldTelemetry?.stop();
        await old?.stop();
        if (closed || token !== generation) return;
        home = '';
        error = null;
        errorCode = null;
        retryAttempt = 0;
        if (state.status !== 'ready') {
          target = null;
          autoBound = null;
          connectionStatus = 'error';
          errorCode = 'settings-invalid';
          error = 'Connection settings are invalid';
          return;
        }
        if (state.values.home && state.values.serverId) {
          autoBound = null;
          target = { home: state.values.home, serverId: state.values.serverId };
          connectionStatus = hasEverConnected ? 'reconnecting' : 'connecting';
          return;
        }
        if (autoBound) {
          target = autoBound;
          connectionStatus = hasEverConnected ? 'reconnecting' : 'connecting';
          return;
        }
        target = null;
        connectionStatus = 'unconfigured';
      });
    scheduleAttempt(token);
    return configuration;
  };

  const maybeAutoBind = async (
    paseo: PluginHandlerContext['paseo'] | undefined,
    agentId?: string,
  ) => {
    if (closed || engine || target || connectionStatus !== 'unconfigured' || !paseo) return;
    if (autoProbing) {
      await autoProbing;
      return;
    }
    if (Date.now() - lastAutoProbeAt < 5000) return;
    lastAutoProbeAt = Date.now();
    const startGen = generation;
    autoProbing = (async () => {
      try {
        let selfServerId: string | undefined;
        try {
          selfServerId = (await paseo.hosts?.list?.())?.self?.serverId;
        } catch {
          // Fall back to agent reference serverId on older hosts.
        }
        if (!selfServerId && agentId) {
          try {
            selfServerId = paseo.agents?.ref?.(agentId)?.address?.serverId;
          } catch {
            // Ignore; stay unconfigured.
          }
        }
        if (!selfServerId || closed || startGen !== generation || target) return;
        const candidates = [
          ...new Set(
            [process.env.PASEO_HOME, '~/.paseo'].filter((value): value is string =>
              Boolean(value?.trim()),
            ),
          ),
        ];
        for (const candidate of candidates) {
          try {
            const binding = await inspectBinding(candidate);
            if (binding.serverId !== selfServerId) continue;
            if (closed || startGen !== generation || target) return;
            autoBound = binding;
            target = binding;
            connectionStatus = 'connecting';
            retryAttempt = 0;
            await scheduleAttempt(startGen);
            return;
          } catch {
            // Try next candidate or leave unconfigured.
          }
        }
      } finally {
        autoProbing = null;
      }
    })();
    await autoProbing;
  };

  const kickRetryIfWaiting = async () => {
    if (!closed && target && !engine && retryTimer && Date.now() - lastAttemptAt >= 1000) {
      clearRetry();
      await scheduleAttempt(generation);
    }
  };

  const statusSnapshot = () => {
    if (engine && !engine.store.fault) {
      if (engine.reconnecting) {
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
  const initialRead = settings
    .read()
    .then((state) => {
      if (generation === 0) return configure(state);
    })
    .catch(() => {
      if (generation === 0) {
        connectionStatus = 'error';
        errorCode = 'settings-read-failed';
        error = 'Unable to read connection settings';
      }
    });

  const requireEngine = async (paseo?: PluginHandlerContext['paseo'], agentId?: string) => {
    await initialRead;
    await configuration;
    await maybeAutoBind(paseo, agentId);
    await kickRetryIfWaiting();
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
  server.handle(rpc.view, async ({ agentId }, context) => {
    await initialRead;
    await configuration;
    await maybeAutoBind(context?.paseo, agentId);
    await kickRetryIfWaiting();
    await configuration;
    const status = statusSnapshot();
    return {
      state: engine?.snapshot(agentId) ?? freshState(),
      ...status,
      now: Date.now(),
    };
  });
  server.handle(rpc.counts, async (_input, context) => {
    await initialRead;
    await configuration;
    await maybeAutoBind(context?.paseo);
    const counts: Record<string, number> = Object.create(null);
    for (const job of engine?.store.state.jobs ?? []) {
      if (['queued', 'dispatching', 'unknown'].includes(job.status))
        counts[job.agentId] = (counts[job.agentId] ?? 0) + 1;
    }
    return counts;
  });
  server.handle(rpc.launchList, async (_input, context) => {
    await initialRead;
    await configuration;
    await maybeAutoBind(context?.paseo);
    await kickRetryIfWaiting();
    await configuration;
    const status = statusSnapshot();
    return {
      launches: (engine?.store.state.launches ?? []).map((launch) =>
        LaunchSummary.parse({
          ...launch,
          preview: launch.text.length > 320 ? `${launch.text.slice(0, 320)}…` : launch.text,
        }),
      ),
      connected: status.connected,
      connectionStatus: status.connectionStatus,
      error: status.error,
      errorCode: status.errorCode,
      autoDetected: status.autoDetected,
    };
  });
  server.handle(rpc.launchCounts, async (_input, context) => {
    await initialRead;
    await configuration;
    await maybeAutoBind(context?.paseo);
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
  server.handle(rpc.launchRead, async ({ id }, context) => {
    const launch = (await requireEngine(context?.paseo)).store.state.launches.find(
      (item) => item.id === id,
    );
    if (!launch) throw new Error('Scheduled conversation unavailable');
    return launch;
  });
  server.handle(rpc.launchConnect, async ({ home }, { paseo }) => {
    const binding = await inspectBinding(home);
    if (binding.serverId !== (await paseo.hosts.list()).self.serverId)
      throw new Error('The directory belongs to a different host');
    return binding;
  });
  server.handle(rpc.launchSubmit, async (input, context) =>
    (await requireEngine(context?.paseo)).launches.submit(input),
  );
  server.handle(rpc.launchEdit, async (input, context) =>
    (await requireEngine(context?.paseo)).launches.edit(input),
  );
  server.handle(rpc.add, async (input, context) =>
    (await requireEngine(context?.paseo, input.agentId)).add(input),
  );
  server.handle(rpc.submit, async (input, context) =>
    (await requireEngine(context?.paseo, input.agentId)).submit(input),
  );
  server.handle(rpc.edit, async (input, context) =>
    (await requireEngine(context?.paseo, input.agentId)).edit(input),
  );
  server.handle(rpc.revise, async (input, context) =>
    (await requireEngine(context?.paseo, input.agentId)).revise(input),
  );
  server.handle(rpc.policy, async (input, context) =>
    (await requireEngine(context?.paseo, input.agentId)).save(input),
  );
  server.handle(rpc.usageDashboard, async (input, context) => {
    await initialRead;
    await configuration;
    await maybeAutoBind(context?.paseo);
    await kickRetryIfWaiting();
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
    return telemetry.dashboard(status.connected, {
      period: input.period,
      offset: input.offset,
      provider: input.provider,
      model: input.model,
      tzOffsetMinutes: input.tzOffsetMinutes,
    });
  });
  server.handle(rpc.usageSummary, async (input, context) => {
    await initialRead;
    await configuration;
    await maybeAutoBind(context?.paseo);
    const status = statusSnapshot();
    if (!telemetry) {
      return buildUsageSummary(freshTelemetryState(), false, Date.now(), input.tzOffsetMinutes);
    }
    return telemetry.summary(status.connected, input.tzOffsetMinutes);
  });
  server.handle(rpc.usagePricingSave, async (input, context) => {
    await requireEngine(context?.paseo);
    if (!telemetry) throw new Error('Telemetry store unavailable');
    const rules = await telemetry.savePricing(input.rules);
    return { ok: true, rules };
  });
  server.handle(rpc.usageManage, async (input, context) => {
    await requireEngine(context?.paseo);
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
    server.addHook('agent.permission.before', async ({ agent }) => {
      engine?.fence(agent.id);
    }),
    server.addHook('agent.permission.after', async ({ agent }) => {
      engine?.wakeAgent(agent.id);
    }),
    server.addHook('agent.archive.after', ({ agent }) =>
      guard(() => engine?.pauseAgent(agent.id, 'archived')),
    ),
    server.addHook('agent.close.after', async ({ agent }) => {
      engine?.fence(agent.id);
    }),
  ];
  return async () => {
    closed = true;
    generation++;
    clearRetry();
    unsubscribe();
    remove.forEach((off) => off());
    engine?.fence();
    await initialRead.catch(() => {});
    await configuration.catch(() => {});
    await autoProbing?.catch(() => {});
    await telemetry?.stop();
    telemetry = null;
    await engine?.stop();
    engine = null;
  };
}
