import {
  useAgent,
  useRpc,
  useTabState,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
  type PluginAgentPanelProps,
  type PluginScreenProps,
  type PluginWorkspaceLayout,
  type PluginWorkspacePanelProps,
} from '@getpaseo/plugin/client';
import { Icon, ProviderIcon, ScrollView } from '@getpaseo/plugin/client/ui';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { z } from 'zod';
import {
  formatElapsedDuration,
  workspaceGoalsInspectRpc,
  type WorkspaceAgentGoalRow,
} from '../shared/contracts';
import { GoalWorkbench } from './goal-workbench';
import { useLiveTimerSeconds } from './hooks';
import { GOAL_STATUS_ICONS, resolveToneColor, resolveVisualGoalTone } from './icons';
import { formatProviderName, stateLabelKey } from './labels';
import { messages } from './messages';

export function GoalInspectorPanel({
  theme,
  host,
  layout,
  workspaceId,
  params,
  tab,
}: PluginAgentPanelProps) {
  const { t } = useTranslation(messages);
  const agentTitle = useAgent(params.agentId, (agent) => agent.title);
  const { setTitle } = tab;

  useEffect(() => {
    if (typeof setTitle !== 'function') return;
    setTitle(agentTitle ? `${t('inspectorPanelTitle')} · ${agentTitle}` : null);
  }, [agentTitle, setTitle, t]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 20,
        paddingBottom: layout.compact ? 28 : 24,
      }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      <View style={{ maxWidth: 680, width: '100%', alignSelf: 'center' }}>
        <GoalWorkbench
          agentId={params.agentId}
          workspaceId={workspaceId}
          theme={theme}
          layout={layout}
          hostId={host.id}
          variant="panel"
        />
      </View>
    </ScrollView>
  );
}

const workspaceTabStateSchema = z.object({
  filter: z.enum(['all', 'active', 'blocked', 'paused', 'complete']).default('all'),
});

export function WorkspaceGoalsPanel({
  theme,
  host,
  layout,
  workspaceId,
  navigation,
  tab,
}: PluginWorkspacePanelProps) {
  const { t, locale } = useTranslation(messages);
  const workspaceName = useWorkspace(workspaceId, (ws) => ws.title ?? ws.name);
  const { setTitle } = tab;
  const [tabState, setTabState] = useTabState(tab, workspaceTabStateSchema, {
    filter: 'all',
  });

  const workspaceLayout: PluginWorkspaceLayout = useWorkspaceLayout(workspaceId);

  useEffect(() => {
    if (typeof setTitle !== 'function') return;
    setTitle(workspaceName ? `${t('workspacePanelTitle')} · ${workspaceName}` : null);
  }, [workspaceName, setTitle, t]);

  const inspectWorkspace = useRpc(workspaceGoalsInspectRpc);
  const query = useQuery({
    queryKey: ['agent-goal', 'workspace', workspaceId],
    staleTime: 2_000,
    queryFn: () => inspectWorkspace({ workspaceId }),
    refetchInterval: 4_500,
  });

  const rows = query.data?.rows ?? [];

  const counts = useMemo(() => {
    let active = 0;
    let blocked = 0;
    let paused = 0;
    let complete = 0;
    for (const row of rows) {
      if (!row.summary.hasGoal) continue;
      const st = row.summary.state;
      if (st === 'active') active += 1;
      else if (st === 'blocked' || st === 'usage_limited' || st === 'budget_limited') blocked += 1;
      else if (st === 'paused') paused += 1;
      else if (st === 'complete') complete += 1;
    }
    return {
      active,
      blocked,
      paused,
      complete,
      totalWithGoal: active + blocked + paused + complete,
    };
  }, [rows]);

  const filteredRows = useMemo(() => {
    if (tabState.filter === 'all') return rows;
    return rows.filter((row) => {
      if (!row.summary.hasGoal) return false;
      const st = row.summary.state;
      if (tabState.filter === 'blocked') {
        return st === 'blocked' || st === 'usage_limited' || st === 'budget_limited';
      }
      return st === tabState.filter;
    });
  }, [rows, tabState.filter]);

  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const base = theme.fontSize?.base ?? 14;
  const lg = theme.fontSize?.lg ?? 16;
  const codeSize = theme.fontSize?.code ?? 12;
  const monoFont = layout.platform === 'ios' ? 'Menlo' : 'monospace';

  const openAgentChat = (agentId: string) => {
    try {
      workspaceLayout.open({ panelId: 'paseo/agent', params: { agentId } });
      return;
    } catch {
      navigation?.openAgent({ agentId, serverId: host.id });
    }
  };

  const openGoalInspector = (agentId: string) => {
    try {
      workspaceLayout.open(
        { panelId: 'goal-inspector', params: { agentId } },
        { placement: { type: 'beside' } },
      );
      return;
    } catch {
      navigation?.openAgent({ agentId, serverId: host.id });
    }
  };

  const filterOptions: {
    id: 'all' | 'active' | 'blocked' | 'paused' | 'complete';
    label: string;
    count?: number;
  }[] = [
    { id: 'all', label: t('filterAll'), count: rows.length },
    { id: 'active', label: t('filterActive'), count: counts.active },
    { id: 'blocked', label: t('filterBlocked'), count: counts.blocked },
    { id: 'paused', label: t('filterPaused'), count: counts.paused },
    { id: 'complete', label: t('filterComplete'), count: counts.complete },
  ];

  const [refreshHovered, setRefreshHovered] = useState(false);

  return (
    <ScrollView
      accessibilityLanguage={locale}
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 20,
        paddingBottom: layout.compact ? 28 : 24,
      }}
    >
      <View style={{ maxWidth: 720, width: '100%', alignSelf: 'center', gap: 14 }}>
        {/* Clean Header */}
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, flex: 1 }}>
            <Text style={{ color: c.foreground, fontSize: lg, fontWeight: '600' }}>
              {t('workspacePanelTitle')}
            </Text>
            {Boolean(workspaceName) && (
              <Text
                numberOfLines={1}
                style={{ color: c.foregroundMuted, fontSize: sm, flexShrink: 1 }}
              >
                {workspaceName}
              </Text>
            )}
          </View>

          <Pressable
            accessibilityRole="button"
            onPress={() => void query.refetch()}
            onHoverIn={() => setRefreshHovered(true)}
            onHoverOut={() => setRefreshHovered(false)}
            style={({ pressed }) => ({
              width: layout.compact ? 36 : 30,
              height: layout.compact ? 36 : 30,
              borderRadius: 6,
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: pressed || refreshHovered ? c.surface2 : 'transparent',
            })}
          >
            {query.isFetching ? (
              <ActivityIndicator size="small" color={c.foregroundMuted} />
            ) : (
              <Icon name="RotateCw" size={14} color={c.foregroundMuted} />
            )}
          </Pressable>
        </View>

        {/* Quiet Inline Filter Segmented Bar */}
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}>
          <View
            style={{
              flexDirection: 'row',
              padding: 3,
              gap: 2,
              borderRadius: 8,
              backgroundColor: c.surface1,
              borderWidth: 1,
              borderColor: c.border,
            }}
          >
            {filterOptions.map((opt) => {
              const selected = tabState.filter === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => setTabState({ filter: opt.id })}
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 5,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 6,
                    backgroundColor: selected ? c.surface2 : 'transparent',
                  }}
                >
                  <Text
                    style={{
                      color: selected ? c.foreground : c.foregroundMuted,
                      fontSize: sm,
                      fontWeight: selected ? '600' : '400',
                    }}
                  >
                    {opt.label}
                  </Text>
                  {typeof opt.count === 'number' && opt.count > 0 && (
                    <Text
                      style={{
                        color: c.foregroundMuted,
                        fontSize: Math.max(11, sm - 1),
                      }}
                    >
                      {opt.count}
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        {/* Empty States */}
        {rows.length === 0 && !query.isLoading ? (
          <View style={{ paddingVertical: 24, gap: 4 }}>
            <Text style={{ color: c.foreground, fontSize: base, fontWeight: '600' }}>
              {t('workspaceEmptyTitle')}
            </Text>
            <Text style={{ color: c.foregroundMuted, fontSize: sm }}>
              {t('workspaceEmptyBody')}
            </Text>
          </View>
        ) : counts.totalWithGoal === 0 && tabState.filter === 'all' ? (
          <Text style={{ color: c.foregroundMuted, fontSize: sm }}>
            {t('workspaceNoGoalsBody')}
          </Text>
        ) : null}

        {/* Single Clean Divided List Container */}
        {filteredRows.length > 0 && (
          <View
            style={{
              borderRadius: 10,
              backgroundColor: c.surface1,
              borderWidth: 1,
              borderColor: c.border,
              overflow: 'hidden',
            }}
          >
            {filteredRows.map((row, index) => (
              <View key={row.agentId}>
                {index > 0 && <View style={{ height: 1, backgroundColor: c.border }} />}
                <WorkspaceAgentGoalRowView
                  row={row}
                  hostId={host.id}
                  theme={theme}
                  compact={layout.compact}
                  sm={sm}
                  base={base}
                  codeSize={codeSize}
                  monoFont={monoFont}
                  dataUpdatedAt={query.dataUpdatedAt}
                  t={t}
                  onOpenChat={() => openAgentChat(row.agentId)}
                  onOpenInspector={() => openGoalInspector(row.agentId)}
                />
              </View>
            ))}
          </View>
        )}
      </View>
    </ScrollView>
  );
}

function WorkspaceAgentGoalRowView({
  row,
  hostId,
  theme,
  compact,
  sm,
  base,
  codeSize,
  monoFont,
  dataUpdatedAt,
  t,
  onOpenChat,
  onOpenInspector,
}: {
  row: WorkspaceAgentGoalRow;
  hostId: string;
  theme: PluginWorkspacePanelProps['theme'];
  compact: boolean;
  sm: number;
  base: number;
  codeSize: number;
  monoFont: string;
  dataUpdatedAt: number;
  t: (key: never, opts?: never) => string;
  onOpenChat: () => void;
  onOpenInspector: () => void;
}) {
  const c = theme.colors;
  const { summary } = row;
  const tone = resolveVisualGoalTone({
    state: summary.state,
    interrupted: summary.interrupted,
  });
  const toneColor = resolveToneColor(tone, theme);
  const liveSeconds = useLiveTimerSeconds(
    null,
    summary,
    row.agentStatus === 'running',
    dataUpdatedAt,
  );
  const ratio =
    summary.checklistTotal > 0
      ? Math.min(1, Math.max(0, summary.checklistDone / summary.checklistTotal))
      : 0;

  const [inspectHovered, setInspectHovered] = useState(false);
  const [chatHovered, setChatHovered] = useState(false);

  const detailLine =
    summary.state === 'blocked' ||
    summary.state === 'usage_limited' ||
    summary.state === 'budget_limited'
      ? (summary.blockerReason ?? summary.objectivePreview)
      : (summary.currentStep ?? summary.objectivePreview);

  return (
    <View style={{ padding: 12, gap: 8 }}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            flex: 1,
            minWidth: 0,
          }}
        >
          {typeof ProviderIcon === 'function' ? (
            <ProviderIcon provider={row.provider} hostId={hostId} size={15} color={c.foreground} />
          ) : (
            <Icon name="Bot" size={15} color={c.foreground} />
          )}
          <Text
            numberOfLines={1}
            style={{ color: c.foreground, fontSize: base, fontWeight: '600', flexShrink: 1 }}
          >
            {row.agentTitle ?? formatProviderName(row.provider)}
          </Text>
        </View>

        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: compact ? 6 : 8,
            flexShrink: 0,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
            <Icon icon={GOAL_STATUS_ICONS[tone]} size={14} color={toneColor} />
            {(!compact || !summary.hasGoal) && (
              <Text
                style={{ color: summary.hasGoal ? toneColor : c.foregroundMuted, fontSize: sm }}
              >
                {t(stateLabelKey(tone) as never)}
              </Text>
            )}
          </View>

          {summary.hasGoal && (
            <Text
              style={{
                color: c.foregroundMuted,
                fontSize: codeSize,
                fontFamily: monoFont,
              }}
            >
              {summary.checklistTotal > 0
                ? `${summary.checklistDone}/${summary.checklistTotal} · `
                : ''}
              {formatElapsedDuration(liveSeconds)}
            </Text>
          )}
        </View>
      </View>

      {summary.hasGoal && Boolean(detailLine) && (
        <Text
          numberOfLines={2}
          style={{
            color: summary.state === 'blocked' ? c.statusDanger : c.foregroundMuted,
            fontSize: sm,
            lineHeight: Math.round(sm * 1.4),
          }}
        >
          {detailLine}
        </Text>
      )}

      {summary.hasGoal && summary.checklistTotal > 0 && (
        <View
          style={{
            height: 3,
            borderRadius: 2,
            backgroundColor: c.surface2,
            overflow: 'hidden',
          }}
        >
          <View
            style={{
              height: '100%',
              width: `${Math.round(ratio * 100)}%`,
              backgroundColor:
                summary.state === 'blocked'
                  ? c.statusDanger
                  : ratio >= 1
                    ? c.statusSuccess
                    : c.accent,
            }}
          />
        </View>
      )}

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Pressable
          accessibilityRole="button"
          onPress={onOpenInspector}
          onHoverIn={() => setInspectHovered(true)}
          onHoverOut={() => setInspectHovered(false)}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 5,
            minHeight: compact ? 34 : 26,
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 5,
            backgroundColor: pressed || inspectHovered ? c.surface2 : 'transparent',
          })}
        >
          <Icon name="PanelRight" size={13} color={c.foregroundMuted} />
          <Text style={{ color: c.foreground, fontSize: sm }}>
            {t('inspectorPanelTitle' as never)}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          onPress={onOpenChat}
          onHoverIn={() => setChatHovered(true)}
          onHoverOut={() => setChatHovered(false)}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 5,
            minHeight: compact ? 34 : 26,
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: 5,
            backgroundColor: pressed || chatHovered ? c.surface2 : 'transparent',
          })}
        >
          <Icon name="MessageSquare" size={13} color={c.foregroundMuted} />
          <Text style={{ color: c.foregroundMuted, fontSize: sm }}>{t('openChat' as never)}</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function GoalDetailScreen({ theme, host, layout, params }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const agentId = params.agentId;

  if (!agentId) {
    return (
      <View
        style={{
          flex: 1,
          padding: 24,
          backgroundColor: theme.colors.surface0,
          justifyContent: 'center',
          alignItems: 'center',
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
          {t('workspaceEmptyBody')}
        </Text>
      </View>
    );
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 16 : 24,
        paddingBottom: layout.compact ? 28 : 24,
      }}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      <View style={{ maxWidth: 680, width: '100%', alignSelf: 'center' }}>
        <GoalWorkbench
          agentId={agentId}
          theme={theme}
          layout={layout}
          hostId={host.id}
          variant="panel"
        />
      </View>
    </ScrollView>
  );
}
