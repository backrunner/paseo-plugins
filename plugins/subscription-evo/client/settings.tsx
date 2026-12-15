import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View } from 'react-native';
import { usePaseo, type PluginSurfaceProps } from '@getpaseo/plugin/client';
import {
  Icon,
  ProviderIcon,
  SettingsCard,
  SettingsSection,
  TextInput,
} from '@getpaseo/plugin/client/ui';
import { useOnHostOnline } from './connection';
import { AutomationEditor } from './panel';
import type { ContinuationDraft } from './continuation';
import { QueueAction } from './queue';
import { settingsTargets, rulesForHost, watchRuleDrafts, updateRuleDraft } from './drafts';
import { useCopy } from './messages';

type Choice = {
  id: string;
  title: string | null;
  provider: string;
  cwd?: string;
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
  const [choosing, setChoosing] = useState(false);
  const snapshot = () => rulesForHost(props.host.id);
  const drafts = useSyncExternalStore(watchRuleDrafts, snapshot, snapshot);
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
            [...entries]
              .sort((a, b) => (b.agent.updatedAt ?? '').localeCompare(a.agent.updatedAt ?? ''))
              .forEach(({ agent }) => directory.set(agent.id, agent));
            // Keep the order stable during live updates so a row can't move under a tap.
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

  const selectedAgent = agents.find((agent) => agent.id === selected);
  const status = reconnecting
    ? c('主机连接已断开，正在重连…', 'Host disconnected, reconnecting…')
    : loading
      ? c('正在加载会话…', 'Loading conversations…')
      : !agents.length
        ? c(
            '还没有会话。发出任务后，输入 /evo-retry 即可在这里设置。',
            'No conversations yet. Send a task, then use /evo-retry to configure it here.',
          )
        : '';
  const hint = {
    color: props.theme.colors.foregroundMuted,
    fontSize: props.theme.fontSize?.sm ?? 12,
    lineHeight: 18,
  };
  if (!selectedAgent || choosing) {
    return (
      <SettingsSection
        title={c('选择会话', 'Choose a conversation')}
        trailing={
          selectedAgent ? (
            <QueueAction
              theme={props.theme}
              compact={props.layout.compact}
              title={c('取消', 'Cancel')}
              label={c('取消', 'Cancel')}
              onPress={() => setChoosing(false)}
            />
          ) : null
        }
      >
        {status ? (
          <Text style={hint}>{status}</Text>
        ) : (
          <ConversationList
            {...props}
            agents={agents}
            selected={selected}
            drafts={drafts}
            onChoose={(id) => {
              select(id);
              settingsTargets.set(paseo.agents.ref(id).address.serverId, id);
              setChoosing(false);
            }}
          />
        )}
      </SettingsSection>
    );
  }

  return (
    <View style={{ gap: 12 }}>
      <SettingsCard>
        <ConversationRow
          {...props}
          agent={selectedAgent}
          showId={needsId(agents, selectedAgent)}
          mode="switch"
          onPress={() => setChoosing(true)}
        />
      </SettingsCard>
      {status ? <Text style={hint}>{status}</Text> : null}
      <AutomationEditor
        key={selected}
        {...props}
        agentId={selected}
        editor={{
          provider: selectedAgent.provider,
          draft: drafts.get(selected) ?? null,
          update(change) {
            const previous = snapshot().get(selected) ?? null;
            const next = typeof change === 'function' ? change(previous) : change;
            updateRuleDraft(props.host.id, selected, next);
          },
        }}
      />
    </View>
  );
}

const PAGE_SIZE = 5;
function ConversationList(
  props: PluginSurfaceProps & {
    agents: Choice[];
    selected: string;
    drafts: ReadonlyMap<string, ContinuationDraft>;
    onChoose(id: string): void;
  },
) {
  const { agents, selected, drafts, theme, layout, onChoose } = props;
  const c = useCopy();
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const { colors } = theme;
  const query = search.trim().toLowerCase();
  const results = query
    ? agents.filter((agent) =>
        [agent.title, agent.provider, agent.cwd, agent.id].some((value) =>
          value?.toLowerCase().includes(query),
        ),
      )
    : agents;
  const label = c('搜索会话、项目或服务商', 'Search conversations, projects or providers');
  const controls = { theme, compact: layout.compact };
  const hint = {
    fontSize: theme.fontSize?.sm ?? 12,
    lineHeight: 18,
    color: colors.foregroundMuted,
  };
  function searchFor(value: string) {
    setLimit(PAGE_SIZE);
    setSearch(value);
  }
  return (
    <View style={{ gap: 10 }}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          paddingLeft: 12,
          paddingRight: 6,
          backgroundColor: colors.surface1,
          borderRadius: 9,
          borderWidth: 1,
          borderColor: colors.border,
        }}
      >
        <Icon name="Search" size={16} color={colors.foregroundMuted} />
        <TextInput
          accessibilityLabel={label}
          placeholder={label}
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          value={search}
          onChangeText={searchFor}
          style={{
            minWidth: 0,
            flex: 1,
            minHeight: layout.compact ? 44 : 36,
            color: colors.foreground,
            fontSize: theme.fontSize?.base ?? 14,
          }}
        />
        {search ? (
          <QueueAction
            {...controls}
            icon="X"
            title={c('清空搜索', 'Clear search')}
            onPress={() => searchFor('')}
          />
        ) : null}
      </View>
      {results.length ? (
        <SettingsCard>
          {results.slice(0, limit).map((agent) => (
            <ConversationRow
              key={agent.id}
              theme={theme}
              layout={layout}
              agent={agent}
              showId={needsId(agents, agent)}
              mode={agent.id === selected ? 'selected' : 'choice'}
              unsaved={drafts.has(agent.id)}
              onPress={() => onChoose(agent.id)}
            />
          ))}
          {results.length > limit ? (
            <QueueAction
              {...controls}
              title={c('显示更多会话', 'Show more conversations')}
              label={c(
                `显示更多 · 还有 ${results.length - limit} 个会话`,
                `Show more · ${results.length - limit} remaining`,
              )}
              icon="ChevronDown"
              onPress={() => setLimit(limit + PAGE_SIZE)}
            />
          ) : null}
        </SettingsCard>
      ) : (
        <Text style={hint}>
          {c(
            '没有匹配的会话，试试项目名或会话 ID。',
            'No matches. Try the project name or conversation ID.',
          )}
        </Text>
      )}
      <Text style={hint}>
        {c(
          '仅对所选会话生效。在会话里输入 /evo-retry 可直接打开。',
          'Changes apply only to the selected conversation. Use /evo-retry to open it directly.',
        )}
      </Text>
    </View>
  );
}

function folderName(agent: Choice) {
  return agent.cwd?.split(/[\\/]/).filter(Boolean).at(-1);
}

function needsId(agents: Choice[], target: Choice) {
  return (
    !target.title?.trim() ||
    agents.some(
      (a) =>
        a.id !== target.id &&
        a.title?.trim() === target.title?.trim() &&
        a.provider === target.provider &&
        folderName(a) === folderName(target),
    )
  );
}

function ConversationRow({
  theme,
  layout,
  agent,
  showId,
  mode,
  unsaved,
  onPress,
}: Pick<PluginSurfaceProps, 'theme' | 'layout'> & {
  agent: Choice;
  showId: boolean;
  mode: 'switch' | 'selected' | 'choice';
  unsaved?: boolean;
  onPress(): void;
}) {
  const c = useCopy();
  const [hover, setHover] = useState(false);
  const title = agent.title?.trim() || c('未命名会话', 'Untitled conversation');
  const folder = folderName(agent);
  const provider =
    agent.provider === 'codex' ? 'Codex' : agent.provider === 'claude' ? 'Claude' : agent.provider;
  const detail = [provider, folder, showId ? agent.id.slice(0, 8) : null]
    .filter(Boolean)
    .join(' · ');
  const { colors } = theme;
  const hint = { color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 };
  const change = c('切换会话', 'Switch conversation');
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={mode === 'switch' ? change : `${title} · ${detail}`}
      accessibilityValue={mode === 'switch' ? { text: `${title} · ${detail}` } : undefined}
      accessibilityState={{ selected: mode === 'selected' }}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingVertical: layout.compact ? 12 : 10,
        paddingHorizontal: 16,
        backgroundColor: pressed || hover ? colors.surface2 : 'transparent',
      })}
    >
      {provider ? (
        <ProviderIcon provider={agent.provider} size={18} color={colors.foreground} />
      ) : (
        <Icon name="MessageSquare" size={18} color={colors.foregroundMuted} />
      )}
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text
          numberOfLines={layout.compact ? 2 : 1}
          style={{
            color: colors.foreground,
            fontSize: theme.fontSize?.base ?? 14,
            fontWeight: '500',
          }}
        >
          {title}
        </Text>
        <Text numberOfLines={1} style={hint}>
          {detail}
        </Text>
      </View>
      {unsaved ? (
        <Text style={{ ...hint, color: colors.statusWarning ?? colors.foreground }}>
          {c('未保存', 'Unsaved')}
        </Text>
      ) : null}
      {mode === 'switch' ? <Text style={hint}>{c('切换', 'Switch')}</Text> : null}
      <Icon
        name={mode === 'switch' ? 'ChevronsUpDown' : mode === 'selected' ? 'Check' : 'ChevronRight'}
        size={15}
        color={mode === 'selected' ? colors.accent : colors.foregroundMuted}
      />
    </Pressable>
  );
}
