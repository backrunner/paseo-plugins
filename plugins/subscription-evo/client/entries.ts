import type { PluginClientContext, PluginButtonRegistration } from '@getpaseo/plugin/client';
import type { PluginText } from '@getpaseo/plugin';
import { SchedulePopover, QueuePopover } from './panel';
import { messages } from './messages';
import { watchQueue } from './drafts';
import * as api from '../shared/contracts';

/** One lightweight count request per host, not one provider query per conversation. */
export function registerEntries(client: PluginClientContext) {
  const lifetime = new AbortController();
  const entries = new Map<
    string,
    {
      workspaceId: string;
      schedule: PluginButtonRegistration<PluginText>;
      queue: PluginButtonRegistration<PluginText>;
    }
  >();
  let counts: Record<string, number> = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeAgents: (() => void) | undefined;
  let releaseAgents: (() => Promise<void>) | undefined;
  let attempt = 0;
  let connecting = false;
  let refreshing = false;
  let refreshAgain = false;
  const remove = (id: string) => {
    const item = entries.get(id);
    item?.schedule.remove();
    item?.queue.remove();
    entries.delete(id);
  };
  const present = (id: string) => {
    const count = counts[id] ?? 0;
    entries.get(id)?.queue.update({
      visible: count > 0,
      label: messages.message('pending', { count }),
    });
  };
  const refresh = async () => {
    if (lifetime.signal.aborted) return;
    if (refreshing) {
      refreshAgain = true;
      return;
    }
    refreshing = true;
    clearTimeout(timer);
    try {
      if (entries.size) {
        const result = await client.rpc(api.counts, {});
        if (!lifetime.signal.aborted) {
          counts = result;
          entries.forEach((_item, id) => present(id));
        }
      }
    } catch {
      // An unavailable host is not proof that a previously visible queue is empty.
    } finally {
      refreshing = false;
      if (!lifetime.signal.aborted) {
        if (refreshAgain) {
          refreshAgain = false;
          void refresh();
        } else timer = setTimeout(() => void refresh(), 5000);
      }
    }
  };
  const register = (agent: {
    id: string;
    workspaceId?: string | null;
    archivedAt?: string | null;
  }) => {
    if (lifetime.signal.aborted) return;
    if (!agent.workspaceId || agent.archivedAt) {
      remove(agent.id);
      return;
    }
    if (entries.get(agent.id)?.workspaceId === agent.workspaceId) return;
    remove(agent.id);
    const { id: agentId, workspaceId } = agent;
    const schedule = client.addComposerPill({
      id: 'schedule',
      workspaceId,
      agentId,
      button: {
        title: messages.message('later'),
        label: messages.message('later'),
        icon: 'Clock',
        behavior: { kind: 'popover', Content: SchedulePopover },
      },
    });
    try {
      const queue = client.addComposerPill({
        id: 'queue',
        workspaceId,
        agentId,
        button: {
          title: messages.message('queue'),
          label: messages.message('queue'),
          icon: 'ListOrdered',
          visible: false,
          behavior: { kind: 'popover', Content: QueuePopover },
        },
      });
      entries.set(agentId, { workspaceId, schedule, queue });
      present(agentId);
    } catch (error) {
      schedule.remove();
      throw error;
    }
  };
  const teardownSubscription = () => {
    unsubscribeAgents?.();
    unsubscribeAgents = undefined;
    const release = releaseAgents;
    releaseAgents = undefined;
    if (release) void release().catch(() => {});
  };
  const scheduleReconnect = () => {
    if (lifetime.signal.aborted || retryTimer) return;
    attempt++;
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4));
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      connectAgents();
    }, delay);
    (retryTimer as { unref?: () => void }).unref?.();
  };
  const connectAgents = () => {
    if (lifetime.signal.aborted || connecting) return;
    connecting = true;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    teardownSubscription();
    void client.paseo.agents
      .list({ subscribe: {}, signal: lifetime.signal })
      .then(({ subscription }) => {
        connecting = false;
        if (lifetime.signal.aborted) {
          void subscription.release?.().catch(() => {});
          return;
        }
        attempt = 0;
        releaseAgents = () => subscription.release?.() ?? Promise.resolve();
        unsubscribeAgents = subscription.subscribe({
          snapshot: ({ entries: agents }) => {
            if (lifetime.signal.aborted) return;
            attempt = 0;
            const ids = new Set(agents.map(({ agent }) => agent.id));
            for (const id of entries.keys()) if (!ids.has(id)) remove(id);
            agents.forEach(({ agent }) => register(agent));
            void refresh();
          },
          update: (event) => {
            if (lifetime.signal.aborted || event.type !== 'agent_update') return;
            if (event.payload.kind === 'upsert') register(event.payload.agent);
            else remove(event.payload.agentId);
          },
          error: () => {
            if (lifetime.signal.aborted) return;
            teardownSubscription();
            scheduleReconnect();
          },
        });
      })
      .catch(() => {
        connecting = false;
        if (!lifetime.signal.aborted) scheduleReconnect();
      });
  };
  const unwatch = watchQueue(() => void refresh());
  connectAgents();
  return () => {
    lifetime.abort();
    clearTimeout(timer);
    clearTimeout(retryTimer);
    teardownSubscription();
    unwatch();
    for (const id of entries.keys()) remove(id);
  };
}
