import {
  useSettings,
  useTranslation,
  useWorkspaceLayout,
  type PluginChatFooterItemProps,
  type PluginWorkspaceLayout,
} from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import { useMemo, useState } from 'react';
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
import { stateLabelKey } from './labels';
import { messages } from './messages';

export function GoalChatFooterCard({
  agentId,
  theme,
  layout,
  openScreen,
}: PluginChatFooterItemProps) {
  const { t, locale } = useTranslation(messages);
  const settings = useSettings(goalPluginSettings);
  const showFooter =
    settings.status === 'ready'
      ? settings.values.showChatFooter
      : DEFAULT_GOAL_PLUGIN_CONFIG.showChatFooter;

  const { meta, snapshot, dataUpdatedAt, fault, isMutating, mutate } = useGoalController(agentId, {
    enabled: Boolean(agentId) && showFooter,
  });

  const workspaceId = meta?.workspaceId ?? null;
  const isRunning = meta?.status === 'running';
  const liveSeconds = useLiveTimerSeconds(snapshot?.timer, meta?.summary, isRunning, dataUpdatedAt);

  const goal = snapshot?.goal ?? null;
  const summary = meta?.summary ?? null;
  const effectiveState = goal?.state ?? summary?.state ?? null;
  const effectiveInterrupted = goal?.interrupted ?? summary?.interrupted;
  const engine = goal?.engine ?? summary?.engine ?? 'plugin-managed';

  if (!showFooter || !effectiveState) return null;

  const tone = resolveVisualGoalTone({
    state: effectiveState,
    interrupted: effectiveInterrupted,
    hasWarning: Boolean(fault),
  });
  const toneColor = resolveToneColor(tone, theme);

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

  const isStoppedAlert =
    effectiveState === 'blocked' ||
    effectiveState === 'usage_limited' ||
    effectiveState === 'budget_limited';

  const headline = isStoppedAlert
    ? (snapshot?.note?.requiredUserAction ??
      snapshot?.note?.blockerReason ??
      goal?.nativeReason ??
      summary?.blockerReason ??
      t(stateLabelKey(tone)))
    : (snapshot?.note?.currentStep ??
      checklistInfo.inProgressTitle ??
      summary?.currentStep ??
      truncateGraphemes(
        (goal?.objective ?? summary?.objectivePreview ?? '').replace(/\s+/g, ' ').trim(),
        100,
      ));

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
      isActive={effectiveState === 'active'}
      isMutating={isMutating}
      toggleA11yLabel={effectiveState === 'active' ? t('btnPause') : t('btnResume')}
      openPanelA11yLabel={t('openSidePanel')}
      colors={c}
      sm={sm}
      codeSize={codeSize}
      monoFont={monoFont}
      compact={layout.compact}
      onToggle={() => {
        if (isMutating || !canToggle) return;
        void mutate({ type: effectiveState === 'active' ? 'pause' : 'resume' });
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
        width: compact ? 32 : 26,
        height: compact ? 32 : 26,
        borderRadius: 5,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: pressed || hovered ? colors.surface2 : 'transparent',
      })}
    >
      <Icon
        name="PanelRight"
        size={13}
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
  isActive,
  isMutating,
  toggleA11yLabel,
  openPanelA11yLabel,
  colors,
  sm,
  codeSize,
  monoFont,
  compact,
  onToggle,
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
  isActive: boolean;
  isMutating: boolean;
  toggleA11yLabel: string;
  openPanelA11yLabel: string;
  colors: PluginChatFooterItemProps['theme']['colors'];
  sm: number;
  codeSize: number;
  monoFont: string;
  compact: boolean;
  onToggle: () => void;
  openScreen: PluginChatFooterItemProps['openScreen'];
}) {
  const [toggleHovered, setToggleHovered] = useState(false);
  const [fallbackHovered, setFallbackHovered] = useState(false);

  return (
    <View
      accessibilityLanguage={locale}
      style={{
        marginTop: 6,
        marginBottom: 2,
        borderRadius: 8,
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        overflow: 'hidden',
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: compact ? 7 : 5,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 7,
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
              flex: 1,
            }}
          >
            {headline}
          </Text>
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {checklistTotal > 0 && (
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: codeSize,
                fontFamily: monoFont,
              }}
            >
              {checklistDone}/{checklistTotal}
            </Text>
          )}

          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: codeSize,
              fontFamily: monoFont,
            }}
          >
            {elapsedText}
          </Text>

          {canToggle && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={toggleA11yLabel}
              disabled={isMutating}
              hitSlop={4}
              onPress={onToggle}
              onHoverIn={() => setToggleHovered(true)}
              onHoverOut={() => setToggleHovered(false)}
              style={({ pressed }) => ({
                width: compact ? 32 : 26,
                height: compact ? 32 : 26,
                borderRadius: 5,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: isMutating ? 0.45 : 1,
                backgroundColor: pressed || toggleHovered ? colors.surface2 : 'transparent',
              })}
            >
              <Icon
                name={isActive ? 'Pause' : 'Play'}
                size={13}
                color={
                  !isActive
                    ? colors.accent
                    : toggleHovered
                      ? colors.foreground
                      : colors.foregroundMuted
                }
              />
            </Pressable>
          )}

          {workspaceId ? (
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
                width: compact ? 32 : 26,
                height: compact ? 32 : 26,
                borderRadius: 5,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: pressed || fallbackHovered ? colors.surface2 : 'transparent',
              })}
            >
              <Icon
                name="PanelRight"
                size={13}
                color={fallbackHovered ? colors.foreground : colors.foregroundMuted}
              />
            </Pressable>
          )}
        </View>
      </View>

      {checklistTotal > 0 && (
        <View style={{ height: 2, backgroundColor: colors.surface2 }}>
          <View
            style={{
              height: '100%',
              width: `${Math.round(ratio * 100)}%`,
              backgroundColor:
                tone === 'blocked' || tone === 'budget_limited'
                  ? colors.statusDanger
                  : ratio >= 1
                    ? colors.statusSuccess
                    : colors.accent,
            }}
          />
        </View>
      )}
    </View>
  );
}
