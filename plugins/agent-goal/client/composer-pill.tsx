import {
  useSettings,
  useTranslation,
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginWorkspaceLayout,
} from '@getpaseo/plugin/client';
import { ComposerPill, Icon, ScrollView } from '@getpaseo/plugin/client/ui';
import { useMemo } from 'react';
import { View } from 'react-native';
import {
  DEFAULT_GOAL_PLUGIN_CONFIG,
  formatElapsedDuration,
  goalPluginSettings,
  summarizeChecklist,
  truncateGraphemes,
} from '../shared/contracts';
import { GoalWorkbench } from './goal-workbench';
import { useGoalController, useLiveTimerSeconds } from './hooks';
import { GOAL_STATUS_ICONS, resolveToneColor, resolveVisualGoalTone } from './icons';
import { stateLabelKey } from './labels';
import { messages } from './messages';

function PopoverBodyWithLayout({
  theme,
  hostId,
  layout,
  workspaceId,
  agentId,
  close,
  openScreen,
}: {
  theme: PluginComposerPillPopoverProps['theme'];
  hostId: string;
  layout: PluginComposerPillPopoverProps['layout'];
  workspaceId: string;
  agentId: string;
  close: () => void;
  openScreen: PluginComposerPillPopoverProps['openScreen'];
}) {
  const workspaceLayout: PluginWorkspaceLayout = useWorkspaceLayout(workspaceId);
  const handleOpenInspector = () => {
    close();
    if (!layout.compact) {
      try {
        workspaceLayout.open(
          { panelId: 'goal-inspector', params: { agentId } },
          { placement: { type: 'beside' } },
        );
        return;
      } catch {
        // Fall back to standalone screen route
      }
    }
    openScreen({ screenId: 'goal-detail', params: { agentId } });
  };
  return (
    <GoalWorkbench
      agentId={agentId}
      workspaceId={workspaceId}
      theme={theme}
      layout={layout}
      hostId={hostId}
      variant="popover"
      onOpenInspectorPanel={handleOpenInspector}
    />
  );
}

function GoalPopoverContent({
  theme,
  host,
  layout,
  workspaceId,
  agentId,
  close,
  openScreen,
}: PluginComposerPillPopoverProps) {
  const padH = layout.compact ? 16 : 12;
  // Use flexGrow/flexShrink WITHOUT flex:1 (flexBasis:0) so desktop auto-height popovers never collapse to 0px,
  // while still scrolling smoothly when content exceeds Paseo's 440px popover / 80% bottom-sheet max height.
  return (
    <View style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, width: '100%' }}>
      <ScrollView
        style={{ flexGrow: 1, flexShrink: 1, minHeight: 0 }}
        contentContainerStyle={{
          paddingHorizontal: padH,
          paddingTop: layout.compact ? 6 : 12,
          paddingBottom: layout.compact ? 24 : 12,
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        {agentId && workspaceId ? (
          <PopoverBodyWithLayout
            theme={theme}
            hostId={host.id}
            layout={layout}
            workspaceId={workspaceId}
            agentId={agentId}
            close={close}
            openScreen={openScreen}
          />
        ) : agentId ? (
          <GoalWorkbench
            agentId={agentId}
            theme={theme}
            layout={layout}
            hostId={host.id}
            variant="popover"
            onOpenInspectorPanel={() => {
              close();
              openScreen({ screenId: 'goal-detail', params: { agentId } });
            }}
          />
        ) : null}
      </ScrollView>
    </View>
  );
}

export function GoalComposerPillItem({
  theme,
  layout,
  workspaceId,
  agentId,
  openPopover,
}: PluginComposerPillItemProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(goalPluginSettings);
  const showPill =
    settings.status === 'ready'
      ? settings.values.showComposerPill
      : DEFAULT_GOAL_PLUGIN_CONFIG.showComposerPill;
  const showFooter =
    settings.status === 'ready'
      ? settings.values.showChatFooter
      : DEFAULT_GOAL_PLUGIN_CONFIG.showChatFooter;

  const {
    meta,
    fallbackSummary: summary,
    snapshot,
    dataUpdatedAt,
    fault,
  } = useGoalController(agentId, {
    enabled: Boolean(agentId) && showPill,
  });

  const isRunning = meta?.status === 'running';
  const liveSeconds = useLiveTimerSeconds(snapshot?.timer, meta?.summary, isRunning, dataUpdatedAt);

  const goal = snapshot?.goal ?? null;
  const handoff = snapshot?.handoff ?? null;

  const effectiveState = goal?.state ?? summary?.state ?? null;
  const effectiveInterrupted = goal?.interrupted ?? summary?.interrupted;

  const tone = resolveVisualGoalTone({
    state: effectiveState,
    interrupted: effectiveInterrupted,
    hasHandoff: !effectiveState && Boolean(handoff),
    hasWarning: Boolean(fault),
  });
  const toneColor = resolveToneColor(tone, theme);

  const checklistCounts = useMemo(() => {
    if (snapshot?.checklist && snapshot.checklist.length > 0) {
      const stats = summarizeChecklist(snapshot.checklist);
      return { done: stats.done, total: stats.total };
    }
    if (summary && summary.checklistTotal > 0) {
      return { done: summary.checklistDone, total: summary.checklistTotal };
    }
    return null;
  }, [snapshot?.checklist, summary?.checklistDone, summary?.checklistTotal]);

  const ColoredPillIcon = useMemo(() => {
    const svgIcon = GOAL_STATUS_ICONS[tone];
    return function ColoredStatusGlyph({ size = 16 }: { size?: number }) {
      return <Icon icon={svgIcon} size={size} color={toneColor} />;
    };
  }, [tone, toneColor]);

  if (!showPill || !workspaceId || !agentId) return null;

  const timeText = formatElapsedDuration(liveSeconds);
  let pillLabel = t('pillEmpty');

  if (!effectiveState) {
    if (handoff) {
      pillLabel =
        handoff.accumulatedSeconds > 0
          ? `${t('pillHandoff')} · ${formatElapsedDuration(handoff.accumulatedSeconds)}`
          : t('pillHandoff');
    }
  } else if (effectiveState === 'complete') {
    const isArchivedFollowUp = snapshot
      ? snapshot.followUpAfterComplete || snapshot.footerDismissed
      : Boolean(summary?.followUpAfterComplete || summary?.footerDismissed);
    const baseMetrics = checklistCounts
      ? `${checklistCounts.done}/${checklistCounts.total} · ${timeText}`
      : timeText;
    pillLabel =
      isArchivedFollowUp || layout.compact ? t('pillDone') : `${t('pillDone')} · ${baseMetrics}`;
  } else {
    // Keep the pill label compact & non-jumping; when the inline chat footer is turned off on wide layouts,
    // surface a concise current-step preview directly in this pill row (which sits right below Paseo's turn loader).
    const baseMetrics = checklistCounts
      ? `${checklistCounts.done}/${checklistCounts.total} · ${timeText}`
      : timeText;
    const inlineHeadline =
      !showFooter && !layout.compact
        ? truncateGraphemes(
            (
              snapshot?.note?.requiredUserAction ??
              snapshot?.note?.blockerReason ??
              snapshot?.note?.currentStep ??
              summary?.blockerReason ??
              summary?.currentStep ??
              ''
            )
              .replace(/\s+/g, ' ')
              .trim(),
            22,
          )
        : '';
    pillLabel = inlineHeadline ? `${inlineHeadline} · ${baseMetrics}` : baseMetrics;
  }

  const accessibleTitle =
    effectiveState === 'complete'
      ? `${t('pillTitle')} · ${pillLabel}`
      : effectiveState
        ? `${t(stateLabelKey(tone))} · ${pillLabel}`
        : t('pillTitle');

  return (
    <ComposerPill
      icon={ColoredPillIcon}
      label={pillLabel}
      title={accessibleTitle}
      onPress={() => openPopover(GoalPopoverContent)}
    />
  );
}
