import { useCallback, useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { usePaseo, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import { SettingsCard, SettingsSection, SettingsSelect } from '@getpaseo/plugin/client/ui';
import { useOnHostOnline } from './connection';
import { AutomationEditor } from './panel';
import { settingsTargets } from './drafts';
import { useCopy } from './messages';

type Choice = {
  id: string;
  title: string | null;
  provider: string;
  archivedAt?: string | null;
  internal?: boolean;
};
export function AutomationSettings(props: PluginSurfaceProps) {
  return <Settings key={props.host.id} {...props} />;
}
function Settings(props: PluginSurfaceProps) {
  const c = useCopy(),
    paseo = usePaseo();
  const [agents, setAgents] = useState<Choice[]>([]);
  const [selected, select] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [attemptKey, setAttemptKey] = useState(0);

  const retryNow = useCallback(() => {
    setAttemptKey((n) => n + 1);
  }, []);
  useOnHostOnline(props.host.id, retryNow);

  useEffect(() => {
    const lifetime = new AbortController();
    const directory = new Map<string, Choice>();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let unsub: (() => void) | undefined;
    let release: (() => Promise<void>) | undefined;
    let attempt = 0;

    const publish = () => {
      if (lifetime.signal.aborted) return;
      const available = [...directory.values()].filter((a) => !a.archivedAt && !a.internal);
      setAgents(available);
      setLoading(false);
      setReconnecting(false);
      select((current) => {
        const serverId = available[0] ? paseo.agents.ref(available[0].id).address.serverId : '';
        const candidate = current || settingsTargets.get(serverId) || '';
        return available.some((a) => a.id === candidate) ? candidate : '';
      });
    };

    const teardown = () => {
      unsub?.();
      unsub = undefined;
      const r = release;
      release = undefined;
      if (r) void r().catch(() => {});
    };

    const scheduleRetry = () => {
      if (lifetime.signal.aborted || retryTimer) return;
      attempt++;
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4));
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void connect();
      }, delay);
      (retryTimer as { unref?: () => void }).unref?.();
    };

    const connect = async () => {
      if (lifetime.signal.aborted) return;
      teardown();
      try {
        const { subscription } = await paseo.agents.list({
          subscribe: {},
          signal: lifetime.signal,
        });
        if (lifetime.signal.aborted) {
          void subscription.release?.().catch(() => {});
          return;
        }
        attempt = 0;
        release = () => subscription.release?.() ?? Promise.resolve();
        unsub = subscription.subscribe({
          snapshot: ({ entries }) => {
            attempt = 0;
            directory.clear();
            entries.forEach(({ agent }) => directory.set(agent.id, agent));
            publish();
          },
          update: (event) => {
            if (event.type !== 'agent_update') return;
            if (event.payload.kind === 'upsert')
              directory.set(event.payload.agent.id, event.payload.agent);
            else directory.delete(event.payload.agentId);
            publish();
          },
          error: () => {
            if (lifetime.signal.aborted) return;
            setReconnecting(true);
            teardown();
            scheduleRetry();
          },
        });
      } catch {
        if (!lifetime.signal.aborted) {
          setReconnecting(true);
          setLoading(false);
          scheduleRetry();
        }
      }
    };

    void connect();
    return () => {
      lifetime.abort();
      clearTimeout(retryTimer);
      teardown();
    };
  }, [paseo, attemptKey]);

  const statusHint = loading
    ? c('正在连接主机…', 'Connecting to host…')
    : reconnecting
      ? c('主机连接已断开，正在重连…', 'Host disconnected, reconnecting…')
      : undefined;

  return (
    <View style={{ gap: 20 }}>
      <SettingsSection title={c('应用到会话', 'Apply to conversation')}>
        {typeof SettingsCard === 'function' ? (
          <SettingsCard>
            <SettingsSelect
              label={c('会话', 'Conversation')}
              hint={statusHint}
              value={selected}
              disabled={loading || (reconnecting && !agents.length)}
              options={[
                { value: '', label: c('选择会话', 'Choose a conversation') },
                ...agents.map((a) => ({
                  value: a.id,
                  label: `${a.title || a.provider || c('会话', 'Conversation')} · ${a.id.slice(0, 8)}`,
                })),
              ]}
              onValueChange={(value) => {
                select(value);
                if (value) settingsTargets.set(paseo.agents.ref(value).address.serverId, value);
              }}
            />
          </SettingsCard>
        ) : (
          <>
            <SettingsSelect
              label={c('会话', 'Conversation')}
              value={selected}
              disabled={loading || (reconnecting && !agents.length)}
              options={[
                { value: '', label: c('选择会话', 'Choose a conversation') },
                ...agents.map((a) => ({
                  value: a.id,
                  label: `${a.title || a.provider || c('会话', 'Conversation')} · ${a.id.slice(0, 8)}`,
                })),
              ]}
              onValueChange={(value) => {
                select(value);
                if (value) settingsTargets.set(paseo.agents.ref(value).address.serverId, value);
              }}
            />
            {statusHint ? (
              <Text
                style={{ color: props.theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}
              >
                {statusHint}
              </Text>
            ) : null}
          </>
        )}
      </SettingsSection>
      {selected ? (
        <AutomationEditor key={`${props.host.id}:${selected}`} {...props} agentId={selected} />
      ) : null}
    </View>
  );
}
