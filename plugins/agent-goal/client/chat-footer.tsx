import {
  useSettings,
  useTranslation,
  useWorkspaceLayout,
  type PluginChatFooterItemProps,
  type PluginWorkspaceLayout,
} from '@getpaseo/plugin/client';
import { Icon, useToast } from '@getpaseo/plugin/client/ui';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  DEFAULT_GOAL_PLUGIN_CONFIG,
  canResumeGoalState,
  formatElapsedDuration,
  goalPluginSettings,
  summarizeChecklist,
  truncateGraphemes,
} from '../shared/contracts';
import { useGoalController, useLiveTimerSeconds } from './hooks';
import { GOAL_STATUS_ICONS, resolveToneColor, resolveVisualGoalTone } from './icons';
import { faultMessageKey, stateLabelKey } from './labels';
import { messages } from './messages';

export function GoalChatFooterCard({
  agentId,
  theme,
  layout,
  openScreen,
}: PluginChatFooterItemProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useToast();
  const settings = useSettings(goalPluginSettings);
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
    isMutating,
    mutate,
  } = useGoalController(agentId, {
    enabled: Boolean(agentId) && showFooter,
  });

  const workspaceId = meta?.workspaceId ?? null;
  const isRunning = meta?.status === 'running';
  const liveSeconds = useLiveTimerSeconds(snapshot?.timer, meta?.summary, isRunning, dataUpdatedAt);
  const [optimisticDismissedGoalId, setOptimisticDismissedGoalId] = useState<string | null>(null);

  const goal = snapshot?.goal ?? null;
  const currentGoalId = goal?.id ?? summary?.goalId ?? null;
  const effectiveState = goal?.state ?? summary?.state ?? null;
  const effectiveInterrupted = goal?.interrupted ?? summary?.interrupted;
  const engine = goal?.engine ?? summary?.engine ?? 'plugin-managed';
  const footerDismissed = snapshot
    ? snapshot.footerDismissed || snapshot.followUpAfterComplete
    : Boolean(summary?.footerDismissed || summary?.followUpAfterComplete);
  useEffect(() => {
    if (
      footerDismissed ||
      effectiveState !== 'complete' ||
      optimisticDismissedGoalId !== currentGoalId
    ) {
      setOptimisticDismissedGoalId(null);
    }
  }, [currentGoalId, effectiveState, footerDismissed, optimisticDismissedGoalId]);

  // IMPORTANT: Keep every React hook unconditionally above early returns (prevents React error #310).
  const checklistInfo = useMemo(() => {
    if (snapshot?.checklist && snapshot.checklist.length > 0) {
      return summarizeChecklist(snapshot.checklist);
    }
    if (summary && summary.checklistTotal > 0) {
      return {
        done: summary.checklistDone,
        total: summary.checklistTotal,
        inProgressTitle: null,
      };
    }
    return { done: 0, total: 0, inProgressTitle: null };
  }, [snapshot?.checklist, summary?.checklistDone, summary?.checklistTotal]);

  const isCompletedHidden =
    effectiveState === 'complete' &&
    (footerDismissed || (currentGoalId !== null && optimisticDismissedGoalId === currentGoalId));

  if (!showFooter || !effectiveState || isCompletedHidden) return null;

  const tone = resolveVisualGoalTone({
    state: effectiveState,
    interrupted: effectiveInterrupted,
    hasWarning: Boolean(fault),
  });
  const toneColor = resolveToneColor(tone, theme);

  const isStoppedAlert =
    effectiveState === 'blocked' ||
    effectiveState === 'usage_limited' ||
    effectiveState === 'budget_limited';

  const objectivePreview = truncateGraphemes(
    (goal?.objective ?? summary?.objectivePreview ?? '').replace(/\s+/g, ' ').trim(),
    effectiveState === 'complete' ? 84 : 100,
  );
  const completionDetail =
    (snapshot?.note?.isCompletionSummary ? snapshot.note.currentStep : null) ??
    summary?.currentStep ??
    objectivePreview;

  const headline = isStoppedAlert
    ? (snapshot?.note?.requiredUserAction ??
      snapshot?.note?.blockerReason ??
      goal?.nativeReason ??
      summary?.blockerReason ??
      t(stateLabelKey(tone)))
    : effectiveState === 'complete'
      ? completionDetail
        ? `${t('stateComplete')} · ${completionDetail}`
        : t('stateComplete')
      : (snapshot?.note?.currentStep ??
        checklistInfo.inProgressTitle ??
        summary?.currentStep ??
        objectivePreview);

  const c = theme.colors;
  const sm = theme.fontSize?.sm ?? 12;
  const codeSize = theme.fontSize?.code ?? 12;
  const monoFont = layout.platform === 'ios' ? 'Menlo' : 'monospace';

  const ratio =
    checklistInfo.total > 0
      ? Math.min(1, Math.max(0, checklistInfo.done / checklistInfo.total))
      : 0;

  const canResume = canResumeGoalState(effectiveState, engine);
  const canToggle = effectiveState === 'active' || canResume;
  const canDismiss = effectiveState === 'complete';

  return (
    <FooterStrip
      agentId={agentId}
      workspaceId={workspaceId}
      locale={locale}
      tone={tone}
      toneColor={toneColor}
      headline={headline || t(stateLabelKey(tone))}
      elapsedText={formatElapsedDuration(liveSeconds)}
      checklistDone={checklistInfo.done}
      checklistTotal={checklistInfo.total}
      ratio={ratio}
      canToggle={canToggle}
      canDismiss={canDismiss}
      isActive={effectiveState === 'active'}
      isMutating={isMutating}
      toggleA11yLabel={effectiveState === 'active' ? t('btnPause') : t('btnResume')}
      openPanelA11yLabel={t('openSidePanel')}
      dismissA11yLabel={t('dismissFooterBar')}
      colors={c}
      sm={sm}
      codeSize={codeSize}
      monoFont={monoFont}
      compact={layout.compact}
      onToggle={async () => {
        if (isMutating || !canToggle) return;
        const result = await mutate({ type: effectiveState === 'active' ? 'pause' : 'resume' });
        if (!result.ok) toast.error(t(faultMessageKey(result.fault)));
      }}
      onDismiss={async () => {
        if (!canDismiss || isMutating) return;
        if (currentGoalId) {
          setOptimisticDismissedGoalId(currentGoalId);
        }
        const result = await mutate({ type: 'dismiss_footer' });
        if (!result.ok) {
          setOptimisticDismissedGoalId(null);
          toast.error(t(faultMessageKey(result.fault)));
        }
      }}
      openScreen={openScreen}
    />
  );
}

function FooterOpenButton({
  workspaceId,
  agentId,
  compact,
  label,
  colors,
  openScreen,
}: {
  workspaceId: string;
  agentId: string;
  compact: boolean;
  label: string;
  colors: PluginChatFooterItemProps['theme']['colors'];
  openScreen: PluginChatFooterItemProps['openScreen'];
}) {
  const workspaceLayout: PluginWorkspaceLayout = useWorkspaceLayout(workspaceId);
  const [hovered, setHovered] = useState(false);

  const handlePress = () => {
    if (!compact) {
      try {
        workspaceLayout.open(
          { panelId: 'goal-inspector', params: { agentId } },
          { placement: { type: 'beside' } },
        );
        return;
      } catch {
        // Fallback to screen route
      }
    }
    openScreen({ screenId: 'goal-detail', params: { agentId } });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onPress={handlePress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        width: compact ? 34 : 28,
        height: compact ? 34 : 28,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: pressed || hovered ? colors.surface2 : 'transparent',
      })}
    >
      <Icon
        name={compact ? 'ArrowUpRight' : 'PanelRight'}
        size={compact ? 15 : 13}
        color={hovered ? colors.foreground : colors.foregroundMuted}
      />
    </Pressable>
  );
}

function FooterStrip({
  agentId,
  workspaceId,
  locale,
  tone,
  toneColor,
  headline,
  elapsedText,
  checklistDone,
  checklistTotal,
  ratio,
  canToggle,
  canDismiss,
  isActive,
  isMutating,
  toggleA11yLabel,
  openPanelA11yLabel,
  dismissA11yLabel,
  colors,
  sm,
  codeSize,
  monoFont,
  compact,
  onToggle,
  onDismiss,
  openScreen,
}: {
  agentId: string;
  workspaceId: string | null;
  locale: string;
  tone: keyof typeof GOAL_STATUS_ICONS;
  toneColor: string;
  headline: string;
  elapsedText: string;
  checklistDone: number;
  checklistTotal: number;
  ratio: number;
  canToggle: boolean;
  canDismiss: boolean;
  isActive: boolean;
  isMutating: boolean;
  toggleA11yLabel: string;
  openPanelA11yLabel: string;
  dismissA11yLabel: string;
  colors: PluginChatFooterItemProps['theme']['colors'];
  sm: number;
  codeSize: number;
  monoFont: string;
  compact: boolean;
  onToggle: () => void;
  onDismiss: () => void;
  openScreen: PluginChatFooterItemProps['openScreen'];
}) {
  const [toggleHovered, setToggleHovered] = useState(false);
  const [fallbackHovered, setFallbackHovered] = useState(false);
  const [dismissHovered, setDismissHovered] = useState(false);

  const progressFillColor =
    tone === 'blocked' || tone === 'budget_limited'
      ? colors.statusDanger
      : ratio >= 1
        ? colors.statusSuccess
        : colors.accent;

  const metaSummaryText =
    checklistTotal > 0 ? `${checklistDone}/${checklistTotal} · ${elapsedText}` : elapsedText;

  const toggleButton = canToggle ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={toggleA11yLabel}
      disabled={isMutating}
      hitSlop={4}
      onPress={onToggle}
      onHoverIn={() => setToggleHovered(true)}
      onHoverOut={() => setToggleHovered(false)}
      style={({ pressed }) => ({
        width: compact ? 34 : 28,
        height: compact ? 34 : 28,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: isMutating ? 0.45 : 1,
        backgroundColor: pressed || toggleHovered ? colors.surface2 : 'transparent',
      })}
    >
      <Icon
        name={isActive ? 'Pause' : 'Play'}
        size={compact ? 14 : 13}
        color={
          !isActive ? colors.accent : toggleHovered ? colors.foreground : colors.foregroundMuted
        }
      />
    </Pressable>
  ) : null;

  const openButton = workspaceId ? (
    <FooterOpenButton
      workspaceId={workspaceId}
      agentId={agentId}
      compact={compact}
      label={openPanelA11yLabel}
      colors={colors}
      openScreen={openScreen}
    />
  ) : (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={openPanelA11yLabel}
      hitSlop={4}
      onPress={() => openScreen({ screenId: 'goal-detail', params: { agentId } })}
      onHoverIn={() => setFallbackHovered(true)}
      onHoverOut={() => setFallbackHovered(false)}
      style={({ pressed }) => ({
        width: compact ? 34 : 28,
        height: compact ? 34 : 28,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: pressed || fallbackHovered ? colors.surface2 : 'transparent',
      })}
    >
      <Icon
        name={compact ? 'ArrowUpRight' : 'PanelRight'}
        size={compact ? 15 : 13}
        color={fallbackHovered ? colors.foreground : colors.foregroundMuted}
      />
    </Pressable>
  );

  const dismissButton = canDismiss ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={dismissA11yLabel}
      hitSlop={4}
      onPress={onDismiss}
      onHoverIn={() => setDismissHovered(true)}
      onHoverOut={() => setDismissHovered(false)}
      style={({ pressed }) => ({
        width: compact ? 34 : 28,
        height: compact ? 34 : 28,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: pressed || dismissHovered ? colors.surface2 : 'transparent',
      })}
    >
      <Icon
        name="X"
        size={compact ? 15 : 13}
        color={dismissHovered ? colors.foreground : colors.foregroundMuted}
      />
    </Pressable>
  ) : null;

  // Match Paseo's streamItemWrapper horizontal gutter (8px = spacing[2]) and turnFooterRow top spacing (16-20px)
  // because Paseo's PluginChatFooterItems gives a raw unpadded container directly above TurnFooter.
  return (
    <View
      accessibilityLanguage={locale}
      style={{
        width: '100%',
        paddingHorizontal: 8,
        paddingTop: compact ? 14 : 18,
        paddingBottom: 2,
      }}
    >
      <View
        style={{
          borderRadius: 10,
          backgroundColor: colors.surface1,
          borderWidth: 1,
          borderColor: colors.border,
          paddingHorizontal: 12,
          paddingVertical: compact ? 9 : 8,
          gap: compact ? 7 : 6,
        }}
      >
        {compact ? (
          <>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={headline}
                onPress={() => openScreen({ screenId: 'goal-detail', params: { agentId } })}
                style={{
                  flexDirection: 'row',
                  alignItems: 'flex-start',
                  gap: 8,
                  flex: 1,
                  minWidth: 0,
                  paddingVertical: 1,
                }}
              >
                <View style={{ paddingTop: 2 }}>
                  <Icon icon={GOAL_STATUS_ICONS[tone]} size={15} color={toneColor} />
                </View>
                <Text
                  numberOfLines={2}
                  style={{
                    color: colors.foreground,
                    fontSize: sm,
                    lineHeight: Math.round(sm * 1.4),
                    flex: 1,
                  }}
                >
                  {headline}
                </Text>
              </Pressable>

              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 }}>
                {toggleButton}
                {openButton}
                {dismissButton}
              </View>
            </View>

            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
              }}
            >
              {checklistTotal > 0 ? (
                <View
                  style={{
                    flex: 1,
                    height: 3,
                    borderRadius: 999,
                    backgroundColor: colors.surface2,
                    overflow: 'hidden',
                  }}
                >
                  <View
                    style={{
                      height: '100%',
                      width: `${Math.round(ratio * 100)}%`,
                      borderRadius: 999,
                      backgroundColor: progressFillColor,
                    }}
                  />
                </View>
              ) : (
                <View style={{ flex: 1 }} />
              )}

              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: codeSize,
                  fontFamily: monoFont,
                  flexShrink: 0,
                }}
              >
                {metaSummaryText}
              </Text>
            </View>
          </>
        ) : (
          <>
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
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
                <Icon icon={GOAL_STATUS_ICONS[tone]} size={15} color={toneColor} />
                <Text
                  numberOfLines={1}
                  style={{
                    color: colors.foreground,
                    fontSize: sm,
                    lineHeight: Math.round(sm * 1.4),
                    flex: 1,
                  }}
                >
                  {headline}
                </Text>
              </View>

              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: codeSize,
                    fontFamily: monoFont,
                  }}
                >
                  {metaSummaryText}
                </Text>

                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
                  {toggleButton}
                  {openButton}
                  {dismissButton}
                </View>
              </View>
            </View>

            {checklistTotal > 0 && (
              <View
                style={{
                  height: 3,
                  borderRadius: 999,
                  backgroundColor: colors.surface2,
                  overflow: 'hidden',
                }}
              >
                <View
                  style={{
                    height: '100%',
                    width: `${Math.round(ratio * 100)}%`,
                    borderRadius: 999,
                    backgroundColor: progressFillColor,
                  }}
                />
              </View>
            )}
          </>
        )}
      </View>
    </View>
  );
}
