import {
  useActionHandler,
  useActionScope,
  useComposers,
  useTranslation,
  type PluginComposer,
  type PluginHostProps,
} from '@getpaseo/plugin/client';
import {
  Icon,
  Markdown,
  ProviderIcon,
  Shortcut,
  TextInput,
  copyText,
  useToast,
} from '@getpaseo/plugin/client/ui';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import {
  canResumeGoalState,
  formatElapsedDuration,
  summarizeChecklist,
  type GoalChecklistItem,
  type GoalEngineKind,
} from '../shared/contracts';
import { useGoalController, useLiveTimerSeconds } from './hooks';
import { GOAL_STATUS_ICONS, resolveToneColor, resolveVisualGoalTone } from './icons';
import { engineLabelKey, faultMessageKey, formatProviderName, stateLabelKey } from './labels';
import { messages } from './messages';

type GoalEditor = { mode: 'start' | 'replace' | 'append'; target: string };

const EMPTY_COMPOSERS: readonly PluginComposer[] = [];
const useSafeComposers = typeof useComposers === 'function' ? useComposers : () => EMPTY_COMPOSERS;
const NOOP_TOAST = { show() {}, error() {} };
const useSafeToast = typeof useToast === 'function' ? useToast : () => NOOP_TOAST;

export interface GoalWorkbenchProps {
  agentId: string;
  workspaceId?: string | null;
  theme: PluginHostProps['theme'];
  layout: PluginHostProps['layout'];
  hostId?: string;
  variant: 'popover' | 'panel';
  onOpenInspectorPanel?: () => void;
}

export function GoalWorkbench({
  agentId,
  theme,
  layout,
  hostId,
  variant,
  onOpenInspectorPanel,
}: GoalWorkbenchProps) {
  const { t, locale } = useTranslation(messages);
  const toast = useSafeToast();

  const {
    meta,
    fallbackSummary,
    snapshot,
    dataUpdatedAt,
    fault,
    clearFault,
    isLoading,
    isMutating,
    refetch,
    mutate,
  } = useGoalController(agentId);

  const composers = useSafeComposers({ agentId });
  const composerPrompt = composers[0]?.prompt?.trim() ?? '';

  const goal = snapshot?.goal ?? null;
  const handoff = snapshot?.handoff ?? null;
  const checklist = snapshot?.checklist ?? [];
  const note = snapshot?.note ?? null;
  const provider = snapshot?.provider ?? meta?.provider ?? 'codex';
  const engine: GoalEngineKind =
    goal?.engine ?? snapshot?.preferredEngine ?? meta?.summary?.engine ?? 'plugin-managed';
  const isAgentRunning = meta?.status === 'running';

  const liveSeconds = useLiveTimerSeconds(
    snapshot?.timer,
    meta?.summary,
    isAgentRunning,
    dataUpdatedAt,
  );
  const checklistStats = useMemo(() => summarizeChecklist(checklist), [checklist]);

  const [editor, setEditor] = useState<GoalEditor | null>(null);
  const editorMode = editor?.mode ?? 'closed';
  // A background refresh may update progress without invalidating the draft.
  // A different session, goal or objective requires a fresh edit.
  const target = useMemo(
    () => JSON.stringify([agentId, snapshot?.sessionId, goal?.id, goal?.objective]),
    [agentId, snapshot?.sessionId, goal?.id, goal?.objective],
  );
  const staleEditor = editor !== null && (!snapshot || editor.target !== target);
  const [draftText, setDraftText] = useState('');
  const [showStepsInput, setShowStepsInput] = useState(false);
  const [draftMilestones, setDraftMilestones] = useState('');

  const [handoffDraft, setHandoffDraft] = useState('');
  const seededHandoffKeyRef = useRef<string | null>(null);

  const [addingStep, setAddingStep] = useState(false);
  const [newMilestoneTitle, setNewMilestoneTitle] = useState('');
  const [objectiveFocused, setObjectiveFocused] = useState(false);
  const [stepsFocused, setStepsFocused] = useState(false);
  const [handoffFocused, setHandoffFocused] = useState(false);
  const [showFullObjective, setShowFullObjective] = useState(variant === 'panel');
  const [confirmingClear, setConfirmingClear] = useState(false);

  // Seed handoff draft independently so switching to "New goal" and canceling never loses it.
  const handoffKey = handoff
    ? `${handoff.fromProvider}:${handoff.fromSessionId ?? ''}:${handoff.objective}`
    : null;
  useEffect(() => {
    if (handoff && handoffKey && seededHandoffKeyRef.current !== handoffKey) {
      seededHandoffKeyRef.current = handoffKey;
      setHandoffDraft(handoff.objective);
    } else if (!handoff) {
      seededHandoffKeyRef.current = null;
    }
  }, [handoff, handoffKey]);

  // Open Start editor automatically only once ground-truth snapshot confirms no goal and no handoff,
  // and only auto-close Start editor when a goal newly appears (never while user explicitly opened "New goal").
  const hasGoal = Boolean(goal);
  const hasHandoff = Boolean(handoff);
  const hasSnapshot = Boolean(snapshot);
  const prevHasGoalRef = useRef<boolean>(hasGoal);
  useEffect(() => {
    const hadGoal = prevHasGoalRef.current;
    prevHasGoalRef.current = hasGoal;
    if (!hasSnapshot) return;
    if (!hasGoal && !hasHandoff) {
      setEditor((current) => current ?? { mode: 'start', target });
    } else if (!hadGoal && hasGoal && !draftText.trim() && !draftMilestones.trim()) {
      setEditor((current) => (current?.mode === 'start' ? null : current));
    }
  }, [hasSnapshot, hasGoal, hasHandoff, target, draftText, draftMilestones]);

  useEffect(() => {
    setConfirmingClear(false);
  }, [target, goal?.state]);

  const effectiveState = goal?.state ?? fallbackSummary?.state ?? null;
  const effectiveInterrupted = goal?.interrupted ?? fallbackSummary?.interrupted;

  const tone = resolveVisualGoalTone({
    state: effectiveState,
    interrupted: effectiveInterrupted,
    hasHandoff: !effectiveState && Boolean(handoff),
    hasWarning: Boolean(fault),
  });
  const toneColor = resolveToneColor(tone, theme);

  const replacesCreatesNewRun =
    engine === 'claude-native' || engine === 'antigravity-native' || engine === 'opencode-native';
  const canResume = canResumeGoalState(goal?.state, engine);

  const surfaceScope = useActionScope('goal-surface', { active: editorMode === 'closed' });
  const editorScope = useActionScope('goal-editor', { active: editorMode !== 'closed' });

  const openStartEditor = () => {
    setConfirmingClear(false);
    setDraftText('');
    setDraftMilestones('');
    setShowStepsInput(false);
    setEditor({ mode: 'start', target });
  };

  const openReplaceEditor = () => {
    if (!goal) return;
    setConfirmingClear(false);
    setDraftText(goal.objective);
    setEditor({ mode: 'replace', target });
  };

  const openAppendEditor = () => {
    if (!goal) return;
    setConfirmingClear(false);
    setDraftText('');
    setEditor({ mode: 'append', target });
  };

  const handleTogglePause = async () => {
    if (!goal || isMutating) return;
    if (goal.state === 'active') {
      await mutate({ type: 'pause' });
    } else if (canResume) {
      await mutate({ type: 'resume' });
    }
  };

  const handleSaveEditor = async () => {
    if (isMutating || staleEditor) return;
    const trimmed = draftText.trim();
    if (!trimmed) return;

    if (editorMode === 'start') {
      const checklistTitles = showStepsInput
        ? draftMilestones
            .split(/\r?\n/)
            .map((line) => line.replace(/^[-*•[\]xX0-9.)\s]+/, '').trim())
            .filter(Boolean)
        : [];
      const res = await mutate({
        type: 'start',
        objective: trimmed,
        ...(checklistTitles.length > 0 ? { checklistTitles } : {}),
      });
      if (res.ok) {
        setDraftText('');
        setDraftMilestones('');
        setShowStepsInput(false);
        setEditor(null);
      }
      return;
    }

    if (editorMode === 'replace') {
      const res = await mutate({ type: 'replace', objective: trimmed });
      if (res.ok) {
        setDraftText('');
        setEditor(null);
      }
      return;
    }

    if (editorMode === 'append') {
      const res = await mutate({ type: 'append', addition: trimmed });
      if (res.ok) {
        setDraftText('');
        setEditor(null);
      }
    }
  };

  const handleAdoptHandoff = async () => {
    if (!handoff || isMutating) return;
    const trimmed = handoffDraft.trim();
    if (!trimmed) return;
    const res = await mutate({
      type: 'handoff',
      ...(trimmed !== handoff.objective ? { objectiveOverride: trimmed } : {}),
    });
    if (res.ok) {
      setEditor(null);
    }
  };

  const handleAddMilestone = async () => {
    const title = newMilestoneTitle.trim();
    if (!title || !goal || isMutating) return;
    const res = await mutate({ type: 'checklist_add', title });
    if (res.ok) {
      setNewMilestoneTitle('');
    }
  };

  const handleCopyObjective = async () => {
    if (!goal) return;
    try {
      await copyText(goal.objective);
      toast.show(t('copiedToast'), { variant: 'success' });
    } catch {
      toast.error(t('copyFailedToast'));
    }
  };

  useActionHandler(
    'goal.toggle-pause',
    () => {
      void handleTogglePause();
    },
    {
      scope: surfaceScope,
      enabled: Boolean(goal && (goal.state === 'active' || canResume) && !isMutating),
    },
  );

  useActionHandler(
    'goal.edit',
    () => {
      openReplaceEditor();
    },
    {
      scope: surfaceScope,
      enabled: Boolean(goal && !isMutating),
    },
  );

  useActionHandler(
    'goal.refresh',
    () => {
      clearFault();
      void refetch();
    },
    {
      scope: surfaceScope,
      enabled: !isMutating,
    },
  );

  useActionHandler(
    'goal.save',
    () => {
      void handleSaveEditor();
    },
    {
      scope: editorScope,
      enabled: Boolean(draftText.trim() && !isMutating && !staleEditor),
    },
  );

  const c = theme.colors;
  const fs = theme.fontSize;
  const sm = fs?.sm ?? 12;
  const base = fs?.base ?? 14;
  const codeSize = fs?.code ?? 13;
  const monoFont = layout.platform === 'ios' ? 'Menlo' : 'monospace';
  const compact = layout.compact;

  const inputBaseStyle = {
    color: c.foreground,
    backgroundColor: variant === 'popover' ? c.surface0 : c.surface1,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: base,
    lineHeight: Math.round(base * 1.4),
    textAlignVertical: 'top' as const,
  };

  const isCompletedGoal = goal?.state === 'complete';
  const completionSummaryText =
    isCompletedGoal && note?.isCompletionSummary ? (note.currentStep ?? null) : null;
  const currentStepText = isCompletedGoal
    ? null
    : (note?.currentStep ?? checklistStats.inProgressTitle ?? null);
  const blockerReasonText = note?.blockerReason ?? goal?.nativeReason ?? null;
  const isBlockedOrLimited =
    goal?.state === 'blocked' ||
    goal?.state === 'usage_limited' ||
    goal?.state === 'budget_limited';
  const hasContextAboveObjective = Boolean(
    currentStepText ||
      completionSummaryText ||
      (isBlockedOrLimited && (blockerReasonText || note?.requiredUserAction)) ||
      checklist.length > 0,
  );
  const shouldRenderFullObjective =
    !hasContextAboveObjective || showFullObjective || variant === 'panel';

  const progressRatio =
    checklistStats.total > 0
      ? Math.min(1, Math.max(0, checklistStats.done / checklistStats.total))
      : 0;

  const displaySeconds = goal
    ? liveSeconds
    : handoff
      ? handoff.accumulatedSeconds
      : fallbackSummary?.hasGoal
        ? liveSeconds
        : 0;
  const showTimer = Boolean(goal || fallbackSummary?.hasGoal || displaySeconds > 0);
  const showShortcuts = !compact && variant === 'panel' && typeof Shortcut === 'function';

  return (
    <View style={{ gap: 12, width: '100%' }} accessibilityLanguage={locale}>
      {/* Top Status Line */}
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          minHeight: compact ? 36 : 28,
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
          <Icon icon={GOAL_STATUS_ICONS[tone]} size={18} color={toneColor} />
          <Text
            numberOfLines={1}
            style={{
              color: c.foreground,
              fontSize: base,
              fontWeight: '600',
              flexShrink: 1,
            }}
          >
            {t(stateLabelKey(tone))}
          </Text>

          {/* Subtle inline context instead of noisy pill badges */}
          {typeof ProviderIcon === 'function' ? (
            <View style={{ opacity: 0.75, paddingLeft: 2 }}>
              <ProviderIcon
                provider={provider}
                hostId={hostId}
                size={13}
                color={c.foregroundMuted}
              />
            </View>
          ) : null}

          {!compact && engine === 'plugin-managed' && (
            <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: sm }}>
              · {t(engineLabelKey(engine))}
            </Text>
          )}

          {isCompletedGoal && snapshot?.followUpAfterComplete && (
            <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: sm }}>
              · {t('followUpCompleteHint')}
            </Text>
          )}

          {typeof goal?.nativeRounds === 'number' && (
            <Text style={{ color: c.foregroundMuted, fontSize: sm }}>
              · {t('roundsCount', { count: goal.nativeRounds })}
            </Text>
          )}

          {!compact && snapshot?.pendingDelivery && (
            <Text style={{ color: c.statusWarning, fontSize: sm }}>
              · {t('pendingDeliveryNotice')}
            </Text>
          )}

          {(isLoading || isMutating) && (
            <ActivityIndicator size="small" color={c.foregroundMuted} />
          )}
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {showTimer && (
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 5,
                paddingHorizontal: 6,
                paddingVertical: 2,
              }}
            >
              {isAgentRunning && effectiveState === 'active' && (
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: c.statusSuccess,
                  }}
                />
              )}
              <Text
                style={{
                  color: c.foregroundMuted,
                  fontSize: codeSize,
                  fontFamily: monoFont,
                }}
              >
                {formatElapsedDuration(displaySeconds)}
              </Text>
            </View>
          )}

          {variant === 'popover' && onOpenInspectorPanel && (
            <IconOnlyAction
              icon={compact ? 'ArrowUpRight' : 'PanelRight'}
              label={t('openSidePanel')}
              compact={compact}
              colors={c}
              onPress={onOpenInspectorPanel}
            />
          )}
        </View>
      </View>

      {/* Sync / Fault Warning (clean left-accented notice) */}
      {fault && (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            paddingLeft: 10,
            borderLeftWidth: 2,
            borderLeftColor: c.statusWarning,
          }}
        >
          <Text
            style={{
              color: c.foreground,
              fontSize: sm,
              lineHeight: Math.round(sm * 1.4),
              flex: 1,
            }}
          >
            {t(faultMessageKey(fault))}
          </Text>
          <GhostAction
            icon="RotateCw"
            label={t('btnRetry')}
            compact={compact}
            colors={c}
            sm={sm}
            onPress={() => {
              clearFault();
              void refetch();
            }}
          />
        </View>
      )}

      {/* Blocked / Usage-Limited / Budget-Limited Details */}
      {goal && isBlockedOrLimited && (blockerReasonText || note?.requiredUserAction) && (
        <View
          style={{
            paddingLeft: 10,
            borderLeftWidth: 2,
            borderLeftColor: toneColor,
            gap: 6,
          }}
        >
          {blockerReasonText && (
            <View style={{ gap: 2 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: sm }}>{t('blockerHeading')}</Text>
              <Text
                selectable
                style={{
                  color: c.foreground,
                  fontSize: base,
                  lineHeight: Math.round(base * 1.4),
                }}
              >
                {blockerReasonText}
              </Text>
            </View>
          )}
          {note?.requiredUserAction && (
            <View style={{ gap: 2 }}>
              <Text style={{ color: c.foregroundMuted, fontSize: sm }}>
                {t('blockerActionHeading')}
              </Text>
              <Text
                selectable
                style={{
                  color: c.foreground,
                  fontSize: base,
                  lineHeight: Math.round(base * 1.4),
                }}
              >
                {note.requiredUserAction}
              </Text>
            </View>
          )}
        </View>
      )}

      {/* Interrupted Turn Notice */}
      {goal?.state === 'paused' && goal.interrupted && editorMode === 'closed' && (
        <View
          style={{
            paddingLeft: 10,
            borderLeftWidth: 2,
            borderLeftColor: c.statusWarning,
          }}
        >
          <Text
            style={{
              color: c.foregroundMuted,
              fontSize: sm,
              lineHeight: Math.round(sm * 1.4),
            }}
          >
            {t('interruptedNotice')}
          </Text>
        </View>
      )}

      {/* Cross-Provider Handoff View */}
      {!goal && handoff && editorMode === 'closed' && (
        <View style={{ gap: 10 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            {typeof ProviderIcon === 'function' ? (
              <ProviderIcon
                provider={handoff.fromProvider}
                hostId={hostId}
                size={13}
                color={c.foregroundMuted}
              />
            ) : null}
            <Text style={{ color: c.foregroundMuted, fontSize: sm }}>
              {t('handoffFrom', {
                provider: formatProviderName(handoff.fromProvider),
                state: handoff.state,
              })}
            </Text>
          </View>

          <TextInput
            multiline
            value={handoffDraft}
            onChangeText={setHandoffDraft}
            onFocus={() => setHandoffFocused(true)}
            onBlur={() => setHandoffFocused(false)}
            placeholder={t('editorObjectivePlaceholder')}
            placeholderTextColor={c.foregroundMuted}
            style={{
              ...inputBaseStyle,
              minHeight: 78,
              maxHeight: 136,
              borderColor: handoffFocused ? c.accent : c.border,
            }}
          />

          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <GhostAction
              icon="Plus"
              label={t('handoffNewInstead')}
              compact={compact}
              colors={c}
              sm={sm}
              onPress={openStartEditor}
            />

            <SolidAction
              icon="ArrowRight"
              label={t('handoffBringOver')}
              disabled={isMutating || !handoffDraft.trim()}
              compact={compact}
              colors={c}
              sm={sm}
              onPress={() => void handleAdoptHandoff()}
            />
          </View>
        </View>
      )}

      {/* Active Current Task / Completion Summary */}
      {goal && (currentStepText || completionSummaryText) && editorMode === 'closed' && (
        <View style={{ gap: 3 }}>
          <Text style={{ color: c.foregroundMuted, fontSize: sm }}>
            {completionSummaryText ? t('completionSummaryLabel') : t('currentStepLabel')}
          </Text>
          <Text
            selectable
            style={{
              color: c.foreground,
              fontSize: base,
              lineHeight: Math.round(base * 1.4),
            }}
          >
            {completionSummaryText ?? currentStepText}
          </Text>
        </View>
      )}

      {/* Steps / Checklist (shown when items exist or user opened "+ Add step") */}
      {goal && editorMode === 'closed' && (checklist.length > 0 || addingStep) && (
        <View style={{ gap: 6 }}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <Text style={{ color: c.foregroundMuted, fontSize: sm }}>
              {t('checklistHeading')}
              {checklistStats.total > 0 ? ` · ${checklistStats.done}/${checklistStats.total}` : ''}
            </Text>

            {!addingStep && (
              <GhostAction
                icon="Plus"
                label={t('checklistAddTrigger')}
                compact={compact}
                colors={c}
                sm={sm}
                onPress={() => setAddingStep(true)}
              />
            )}
          </View>

          {checklistStats.total > 0 && (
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
                  width: `${Math.round(progressRatio * 100)}%`,
                  backgroundColor: isBlockedOrLimited
                    ? c.statusDanger
                    : progressRatio >= 1
                      ? c.statusSuccess
                      : c.accent,
                }}
              />
            </View>
          )}

          {checklist.length > 0 && (
            <View style={{ gap: 2 }}>
              {checklist.map((item) => (
                <ChecklistRow
                  key={item.id}
                  item={item}
                  disabled={isMutating}
                  compact={compact}
                  colors={c}
                  sm={sm}
                  onToggle={(done) =>
                    void mutate({ type: 'checklist_toggle', itemId: item.id, done })
                  }
                  onRemove={() => void mutate({ type: 'checklist_remove', itemId: item.id })}
                />
              ))}
            </View>
          )}

          {addingStep && (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 2 }}>
              <TextInput
                value={newMilestoneTitle}
                onChangeText={setNewMilestoneTitle}
                placeholder={t('checklistAddPlaceholder')}
                placeholderTextColor={c.foregroundMuted}
                onSubmitEditing={() => void handleAddMilestone()}
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: c.foreground,
                  backgroundColor: variant === 'popover' ? c.surface0 : c.surface1,
                  borderWidth: 1,
                  borderColor: c.accent,
                  borderRadius: 6,
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  fontSize: sm,
                  minHeight: compact ? 36 : 30,
                }}
              />
              <SolidAction
                label={t('checklistAddButton')}
                disabled={!newMilestoneTitle.trim() || isMutating}
                compact={compact}
                colors={c}
                sm={sm}
                onPress={() => void handleAddMilestone()}
              />
              <IconOnlyAction
                icon="X"
                label={t('btnCancel')}
                compact={compact}
                colors={c}
                onPress={() => {
                  setNewMilestoneTitle('');
                  setAddingStep(false);
                }}
              />
            </View>
          )}
        </View>
      )}

      {/* Objective Body / Disclosure */}
      {goal && editorMode === 'closed' && (
        <View style={{ gap: 6 }}>
          {hasContextAboveObjective && variant === 'popover' && (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showFullObjective }}
              onPress={() => setShowFullObjective((prev) => !prev)}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                alignSelf: 'flex-start',
                gap: 4,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: c.foregroundMuted, fontSize: sm }}>
                {showFullObjective ? t('hideFullObjective') : t('showFullObjective')}
              </Text>
              <Icon
                name={showFullObjective ? 'ChevronUp' : 'ChevronDown'}
                size={13}
                color={c.foregroundMuted}
              />
            </Pressable>
          )}

          {shouldRenderFullObjective && (
            <View
              style={
                hasContextAboveObjective
                  ? {
                      paddingLeft: 10,
                      borderLeftWidth: 2,
                      borderLeftColor: c.border,
                    }
                  : undefined
              }
            >
              {typeof Markdown === 'function' ? (
                <Markdown>{goal.objective}</Markdown>
              ) : (
                <Text
                  selectable
                  style={{
                    color: c.foreground,
                    fontSize: base,
                    lineHeight: Math.round(base * 1.45),
                  }}
                >
                  {goal.objective}
                </Text>
              )}
            </View>
          )}
        </View>
      )}

      {/* Clean Start / Edit / Append Form */}
      {editorMode !== 'closed' && (
        <View style={{ gap: 10 }}>
          {staleEditor && (
            <Text accessibilityLiveRegion="polite" style={{ color: c.statusWarning, fontSize: sm }}>
              {t('faultGoalConflict')}
            </Text>
          )}
          <TextInput
            multiline
            value={draftText}
            onChangeText={setDraftText}
            onFocus={() => setObjectiveFocused(true)}
            onBlur={() => setObjectiveFocused(false)}
            placeholder={
              editorMode === 'append'
                ? t('editorAppendPlaceholder')
                : t('editorObjectivePlaceholder')
            }
            placeholderTextColor={c.foregroundMuted}
            style={{
              ...inputBaseStyle,
              minHeight: 78,
              maxHeight: 160,
              borderColor: objectiveFocused ? c.accent : c.border,
            }}
          />

          {editorMode === 'start' && !draftText.trim() && composerPrompt.length > 0 && (
            <View style={{ flexDirection: 'row' }}>
              <GhostAction
                icon="CornerDownLeft"
                label={t('useComposerDraft')}
                compact={compact}
                colors={c}
                sm={sm}
                onPress={() => setDraftText(composerPrompt)}
              />
            </View>
          )}

          {editorMode === 'start' && showStepsInput && (
            <TextInput
              multiline
              value={draftMilestones}
              onChangeText={setDraftMilestones}
              onFocus={() => setStepsFocused(true)}
              onBlur={() => setStepsFocused(false)}
              placeholder={t('editorMilestonesPlaceholder')}
              placeholderTextColor={c.foregroundMuted}
              style={{
                ...inputBaseStyle,
                minHeight: 60,
                maxHeight: 120,
                fontSize: sm,
                borderColor: stepsFocused ? c.accent : c.border,
              }}
            />
          )}

          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
              {(goal || handoff || staleEditor) && (
                <GhostAction
                  label={t('btnCancel')}
                  compact={compact}
                  colors={c}
                  sm={sm}
                  onPress={() => {
                    setDraftText('');
                    setDraftMilestones('');
                    setShowStepsInput(false);
                    setEditor(goal || handoff ? null : { mode: 'start', target });
                  }}
                />
              )}

              {editorMode === 'start' && (
                <GhostAction
                  icon={showStepsInput ? 'ChevronUp' : 'ListChecks'}
                  label={showStepsInput ? t('editorStepsToggleHide') : t('editorStepsToggleShow')}
                  compact={compact}
                  colors={c}
                  sm={sm}
                  onPress={() => setShowStepsInput((v) => !v)}
                />
              )}
            </View>

            <SolidAction
              icon="Check"
              label={
                editorMode === 'append'
                  ? t('btnSaveAppend')
                  : editorMode === 'replace'
                    ? replacesCreatesNewRun
                      ? t('btnSaveReplace')
                      : t('btnSaveEdit')
                    : t('btnStartGoal')
              }
              shortcutAction={showShortcuts ? 'goal.save' : undefined}
              disabled={!draftText.trim() || isMutating || staleEditor}
              compact={compact}
              colors={c}
              sm={sm}
              onPress={() => void handleSaveEditor()}
            />
          </View>
        </View>
      )}

      {/* Hairline Divider + Action Toolbar */}
      {goal && editorMode === 'closed' && (
        <>
          <View style={{ height: 1, backgroundColor: c.border }} />

          {confirmingClear ? (
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <Text style={{ color: c.foreground, fontSize: sm, flex: 1 }}>
                {t('clearConfirmPrompt')}
              </Text>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <GhostAction
                  icon="Trash2"
                  label={t('btnConfirmClear')}
                  tone="danger"
                  disabled={isMutating}
                  compact={compact}
                  colors={c}
                  sm={sm}
                  onPress={async () => {
                    const res = await mutate({ type: 'clear' });
                    if (res.ok) setConfirmingClear(false);
                  }}
                />
                <GhostAction
                  label={t('btnCancel')}
                  compact={compact}
                  colors={c}
                  sm={sm}
                  onPress={() => setConfirmingClear(false)}
                />
              </View>
            </View>
          ) : (
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                flexWrap: 'wrap',
              }}
            >
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 4,
                }}
              >
                {goal.state === 'active' && (
                  <GhostAction
                    icon="Pause"
                    label={t('btnPause')}
                    shortcutAction={showShortcuts ? 'goal.toggle-pause' : undefined}
                    disabled={isMutating}
                    compact={compact}
                    colors={c}
                    sm={sm}
                    onPress={() => void handleTogglePause()}
                  />
                )}

                {canResume && (
                  <SolidAction
                    icon="Play"
                    label={t('btnResume')}
                    shortcutAction={showShortcuts ? 'goal.toggle-pause' : undefined}
                    disabled={isMutating}
                    compact={compact}
                    colors={c}
                    sm={sm}
                    onPress={() => void handleTogglePause()}
                  />
                )}

                {isCompletedGoal && (
                  <SolidAction
                    icon="Plus"
                    label={t('btnNewGoal')}
                    disabled={isMutating}
                    compact={compact}
                    colors={c}
                    sm={sm}
                    onPress={openStartEditor}
                  />
                )}

                <GhostAction
                  icon="Pencil"
                  label={replacesCreatesNewRun ? t('btnReplace') : t('btnEdit')}
                  shortcutAction={showShortcuts ? 'goal.edit' : undefined}
                  disabled={isMutating}
                  compact={compact}
                  colors={c}
                  sm={sm}
                  onPress={openReplaceEditor}
                />

                {engine !== 'opencode-native' && (
                  <GhostAction
                    icon="Plus"
                    label={t('btnAppend')}
                    disabled={isMutating}
                    compact={compact}
                    colors={c}
                    sm={sm}
                    onPress={openAppendEditor}
                  />
                )}

                {checklist.length === 0 && !addingStep && (
                  <GhostAction
                    icon="ListChecks"
                    label={t('checklistHeading')}
                    disabled={isMutating}
                    compact={compact}
                    colors={c}
                    sm={sm}
                    onPress={() => setAddingStep(true)}
                  />
                )}

                {goal.engine === 'plugin-managed' && goal.state !== 'complete' && (
                  <GhostAction
                    icon="Check"
                    label={t('btnComplete')}
                    disabled={isMutating}
                    compact={compact}
                    colors={c}
                    sm={sm}
                    onPress={() => void mutate({ type: 'complete' })}
                  />
                )}
              </View>

              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
                <IconOnlyAction
                  icon="Copy"
                  label={t('copyObjective')}
                  compact={compact}
                  colors={c}
                  onPress={() => void handleCopyObjective()}
                />
                <IconOnlyAction
                  icon="Trash2"
                  label={t('btnClear')}
                  dangerOnHover
                  disabled={isMutating}
                  compact={compact}
                  colors={c}
                  onPress={() => {
                    if (isCompletedGoal) {
                      void mutate({ type: 'clear' });
                    } else {
                      setConfirmingClear(true);
                    }
                  }}
                />
              </View>
            </View>
          )}
        </>
      )}
    </View>
  );
}

function GhostAction({
  icon,
  label,
  shortcutAction,
  tone = 'default',
  disabled = false,
  compact,
  colors,
  sm,
  onPress,
}: {
  icon?: string;
  label: string;
  shortcutAction?: string;
  tone?: 'default' | 'danger';
  disabled?: boolean;
  compact: boolean;
  colors: PluginHostProps['theme']['colors'];
  sm: number;
  onPress: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const fg = tone === 'danger' ? colors.statusDanger : colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        minHeight: compact ? 38 : 30,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        opacity: disabled ? 0.45 : 1,
        backgroundColor: pressed || hovered ? colors.surface2 : 'transparent',
      })}
    >
      {icon ? <Icon name={icon} size={14} color={fg} /> : null}
      <Text style={{ color: fg, fontSize: sm, fontWeight: '500' }}>{label}</Text>
      {shortcutAction && typeof Shortcut === 'function' ? (
        <Shortcut action={shortcutAction} />
      ) : null}
    </Pressable>
  );
}

function SolidAction({
  icon,
  label,
  shortcutAction,
  disabled = false,
  compact,
  colors,
  sm,
  onPress,
}: {
  icon?: string;
  label: string;
  shortcutAction?: string;
  disabled?: boolean;
  compact: boolean;
  colors: PluginHostProps['theme']['colors'];
  sm: number;
  onPress: () => void;
}) {
  const [hovered, setHovered] = useState(false);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        minHeight: compact ? 38 : 30,
        paddingHorizontal: 11,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: colors.accent,
        opacity: disabled ? 0.45 : pressed ? 0.85 : hovered ? 0.92 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={13} color={colors.accentForeground} /> : null}
      <Text style={{ color: colors.accentForeground, fontSize: sm, fontWeight: '600' }}>
        {label}
      </Text>
      {shortcutAction && typeof Shortcut === 'function' ? (
        <Shortcut action={shortcutAction} />
      ) : null}
    </Pressable>
  );
}

function IconOnlyAction({
  icon,
  label,
  active = false,
  dangerOnHover = false,
  disabled = false,
  compact,
  colors,
  onPress,
}: {
  icon: string;
  label: string;
  active?: boolean;
  dangerOnHover?: boolean;
  disabled?: boolean;
  compact: boolean;
  colors: PluginHostProps['theme']['colors'];
  onPress: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const size = compact ? 40 : 32;
  const glyphSize = compact ? 18 : 15;
  const iconColor =
    dangerOnHover && hovered
      ? colors.statusDanger
      : active
        ? colors.accent
        : hovered
          ? colors.foreground
          : colors.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, ...(active ? { selected: true } : {}) }}
      disabled={disabled}
      hitSlop={4}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        width: size,
        height: size,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: disabled ? 0.45 : 1,
        backgroundColor: pressed || hovered || active ? colors.surface2 : 'transparent',
      })}
    >
      <Icon name={icon} size={glyphSize} color={iconColor} />
    </Pressable>
  );
}

function ChecklistRow({
  item,
  disabled,
  compact,
  colors,
  sm,
  onToggle,
  onRemove,
}: {
  item: GoalChecklistItem;
  disabled: boolean;
  compact: boolean;
  colors: PluginHostProps['theme']['colors'];
  sm: number;
  onToggle: (done: boolean) => void;
  onRemove: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const isDone = item.status === 'done' || item.status === 'skipped';

  const iconName =
    item.status === 'done'
      ? 'CircleCheck'
      : item.status === 'in_progress'
        ? 'CircleDot'
        : item.status === 'blocked'
          ? 'CircleAlert'
          : item.status === 'skipped'
            ? 'CircleSlash'
            : 'Circle';

  const iconColor =
    item.status === 'done'
      ? colors.statusSuccess
      : item.status === 'in_progress'
        ? colors.accent
        : item.status === 'blocked'
          ? colors.statusDanger
          : colors.foregroundMuted;

  return (
    <View
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingVertical: compact ? 7 : 4,
        paddingHorizontal: 4,
        borderRadius: 6,
        backgroundColor: hovered ? colors.surface2 : 'transparent',
      }}
    >
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked: isDone, disabled }}
        disabled={disabled}
        onPress={() => onToggle(!isDone)}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, flex: 1, minWidth: 0 }}
      >
        <View style={{ paddingTop: 2 }}>
          <Icon name={iconName} size={compact ? 15 : 14} color={iconColor} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text
            style={{
              color: isDone ? colors.foregroundMuted : colors.foreground,
              fontSize: sm,
              lineHeight: Math.round(sm * 1.4),
              textDecorationLine: isDone ? 'line-through' : 'none',
            }}
          >
            {item.title}
          </Text>
          {item.detail ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: Math.max(11, sm - 1) }}>
              {item.detail}
            </Text>
          ) : null}
        </View>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        disabled={disabled}
        hitSlop={6}
        onPress={onRemove}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        style={{
          width: compact ? 32 : 24,
          height: compact ? 32 : 24,
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: 5,
          opacity: compact || hovered ? 0.85 : 0.35,
        }}
      >
        <Icon name="X" size={compact ? 13 : 12} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
}
