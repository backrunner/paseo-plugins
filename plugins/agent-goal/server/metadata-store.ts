import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  GoalFaultError,
  HANDOFF_METADATA_KEY,
  SUMMARY_METADATA_KEY,
  TIMER_METADATA_KEY,
  buildMetadataSummary,
  goalActivityNoteSchema,
  goalChecklistItemSchema,
  goalEngineKindSchema,
  goalLifecycleStateSchema,
  handoffStateSchema,
  metadataSummaryFingerprint,
  parseMetadataSummary,
  type ChecklistItemStatus,
  type GoalActivityNote,
  type GoalChecklistItem,
  type GoalEngineKind,
  type GoalHandoffCandidate,
  type GoalLifecycleState,
  type GoalRecord,
  type GoalTimerView,
  type GoalViewSnapshot,
} from '../shared/contracts';

export const storedPluginGoalSchema = z.object({
  id: z.string().min(1),
  objective: z.string().min(1),
  state: goalLifecycleStateSchema,
  updatedAtMs: z.number().int().nonnegative(),
});
export type StoredPluginGoal = z.output<typeof storedPluginGoalSchema>;

export const storedTimerStateSchema = z.object({
  goalId: z.string().min(1),
  objectiveHash: z.string().min(1).optional(),
  objective: z.string().min(1).optional(),
  sessionKey: z.string().min(1),
  engine: goalEngineKindSchema,
  accumulatedSeconds: z.number().int().nonnegative(),
  priorCarrySeconds: z.number().int().nonnegative().default(0),
  activeTurnAnchorMs: z.number().int().nonnegative().nullable(),
  updatedAtMs: z.number().int().nonnegative(),
});
export type StoredTimerState = z.output<typeof storedTimerStateSchema>;

export function hashGoalObjective(objective: string): string {
  return createHash('sha256').update(objective).digest('hex').slice(0, 16);
}

// Keep private detail out of the summary. Serialize fields in a fixed order so
// a metadata round trip or a ticking clock cannot generate a new revision.
export function goalRevision(snapshot: GoalViewSnapshot): string {
  const { goal, note, timer } = snapshot;
  const content = [
    snapshot.provider,
    snapshot.sessionId,
    goal?.id,
    goal?.engine,
    goal?.state,
    goal?.objective,
    goal?.interrupted,
    goal?.nativeRounds,
    goal?.nativeReason,
    snapshot.checklist.map(({ id, title, status, detail }) => [id, title, status, detail]),
    note?.currentStep,
    note?.isCompletionSummary,
    note?.blockerReason,
    note?.requiredUserAction,
    timer.accumulatedSeconds,
    timer.turnStartedAtMs,
    timer.isTicking,
    snapshot.footerDismissed,
    snapshot.followUpAfterComplete,
  ];
  return createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 24);
}

function resolveStoredTimerObjectiveHash(timer: StoredTimerState): string {
  if (timer.objectiveHash) return timer.objectiveHash;
  if (timer.objective) return hashGoalObjective(timer.objective);
  return '';
}

export const storedHandoffStateSchema = z.object({
  provider: z.string().min(1),
  engine: goalEngineKindSchema,
  sessionId: z.string().nullable(),
  goalId: z.string().min(1),
  objective: z.string().min(1),
  state: handoffStateSchema,
  accumulatedSeconds: z.number().int().nonnegative(),
  checklist: z.array(goalChecklistItemSchema),
  updatedAtMs: z.number().int().nonnegative(),
});
export type StoredHandoffState = z.output<typeof storedHandoffStateSchema>;

const storedChecklistEnvelopeSchema = z.object({
  goalId: z.string().min(1),
  items: z.array(goalChecklistItemSchema),
});

const storedNoteEnvelopeSchema = z.object({
  goalId: z.string().min(1),
  note: goalActivityNoteSchema,
});

export const storedCompletedGoalMetaSchema = z.object({
  goalId: z.string().min(1),
  updatedAtMs: z.number().int().nonnegative().default(0),
  footerDismissed: z.boolean().default(false),
  followUpAfterComplete: z.boolean().default(false),
  cleared: z.boolean().default(false),
});
export type StoredCompletedGoalMeta = z.output<typeof storedCompletedGoalMetaSchema>;

export function buildSessionScopeKey(
  provider: string,
  sessionId: string | null,
  agentId: string,
): string {
  const cleanProvider = provider.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanSession = (sessionId ?? `agent_${agentId}`).replace(/[^a-zA-Z0-9_:-]/g, '_');
  return `${cleanProvider}.${cleanSession}`;
}

export function pluginGoalKey(scopeKey: string): string {
  return `agent-goal.plugin.${scopeKey}`;
}

export function checklistKey(scopeKey: string): string {
  return `agent-goal.checklist.${scopeKey}`;
}

export function activityNoteKey(scopeKey: string): string {
  return `agent-goal.note.${scopeKey}`;
}

export function completedGoalMetaKey(scopeKey: string): string {
  return `agent-goal.completed.${scopeKey}`;
}

export function clearedNativeGoalKey(scopeKey: string): string {
  return `agent-goal.native-cleared.${scopeKey}`;
}

export function readClearedNativeGoal(
  metadata: Readonly<Record<string, unknown>> | undefined,
  scopeKey: string,
): StoredCompletedGoalMeta | null {
  // Older versions used the same key for native suppression and footer dismissal.
  const legacy = readStoredCompletedGoalMeta(metadata, scopeKey);
  if (legacy?.cleared) return legacy;
  return (
    storedCompletedGoalMetaSchema.safeParse(metadata?.[clearedNativeGoalKey(scopeKey)]).data ?? null
  );
}

export function readStoredCompletedGoalMeta(
  metadata: Readonly<Record<string, unknown>> | undefined,
  scopeKey: string,
): StoredCompletedGoalMeta | null {
  const parsed = storedCompletedGoalMetaSchema.safeParse(
    metadata?.[completedGoalMetaKey(scopeKey)],
  );
  return parsed.success ? parsed.data : null;
}

export function buildCompletedGoalMetaPatch(
  scopeKey: string,
  meta: StoredCompletedGoalMeta | null,
): Record<string, unknown> {
  if (!meta || (!meta.footerDismissed && !meta.followUpAfterComplete && !meta.cleared)) {
    return { [completedGoalMetaKey(scopeKey)]: null };
  }
  return {
    [completedGoalMetaKey(scopeKey)]: meta,
  };
}

export function shouldSuppressClearedCompletedGoal(
  goal: GoalRecord | null,
  completedMeta: StoredCompletedGoalMeta | null,
): boolean {
  if (!goal || !completedMeta || !completedMeta.cleared) return false;
  if (goal.state !== 'complete') return false;
  if (goal.id !== completedMeta.goalId) return false;
  if (
    goal.updatedAtMs !== undefined &&
    completedMeta.updatedAtMs > 0 &&
    goal.updatedAtMs !== completedMeta.updatedAtMs
  ) {
    return false;
  }
  return true;
}

export function readStoredPluginGoal(
  metadata: Readonly<Record<string, unknown>> | undefined,
  scopeKey: string,
): StoredPluginGoal | null {
  const parsed = storedPluginGoalSchema.safeParse(metadata?.[pluginGoalKey(scopeKey)]);
  return parsed.success ? parsed.data : null;
}

export function toPluginGoalRecord(stored: StoredPluginGoal): GoalRecord {
  return {
    id: stored.id,
    objective: stored.objective,
    state: stored.state,
    engine: 'plugin-managed',
    updatedAtMs: stored.updatedAtMs,
  };
}

export function readStoredChecklist(
  metadata: Readonly<Record<string, unknown>> | undefined,
  scopeKey: string,
  goalId: string | null,
): GoalChecklistItem[] {
  if (!goalId) return [];
  const parsed = storedChecklistEnvelopeSchema.safeParse(metadata?.[checklistKey(scopeKey)]);
  if (!parsed.success || parsed.data.goalId !== goalId) return [];
  return parsed.data.items;
}

export function buildChecklistPatch(
  scopeKey: string,
  goalId: string | null,
  items: GoalChecklistItem[],
): Record<string, unknown> {
  if (!goalId || items.length === 0) {
    return { [checklistKey(scopeKey)]: null };
  }
  return {
    [checklistKey(scopeKey)]: {
      goalId,
      items,
    },
  };
}

export function readStoredActivityNote(
  metadata: Readonly<Record<string, unknown>> | undefined,
  scopeKey: string,
  goalId: string | null,
  goalState: GoalLifecycleState | null,
): GoalActivityNote | null {
  if (!goalId || !goalState) return null;
  const parsed = storedNoteEnvelopeSchema.safeParse(metadata?.[activityNoteKey(scopeKey)]);
  if (!parsed.success || parsed.data.goalId !== goalId) return null;
  return visibleActivityNote(parsed.data.note, goalState);
}

export function visibleActivityNote(
  note: GoalActivityNote | null,
  goalState: GoalLifecycleState | null,
): GoalActivityNote | null {
  if (
    !note ||
    !goalState ||
    (!note.currentStep && !note.blockerReason && !note.requiredUserAction)
  ) {
    return null;
  }
  if (goalState === 'complete') {
    if (note.currentStep && note.isCompletionSummary) {
      return {
        currentStep: note.currentStep,
        isCompletionSummary: true,
        updatedAtMs: note.updatedAtMs,
      };
    }
    return null;
  }
  const isBlockedLike =
    goalState === 'blocked' || goalState === 'usage_limited' || goalState === 'budget_limited';
  if (!isBlockedLike && (note.blockerReason || note.requiredUserAction)) {
    if (!note.currentStep) return null;
    return {
      currentStep: note.currentStep,
      updatedAtMs: note.updatedAtMs,
    };
  }
  return note;
}

export function buildActivityNotePatch(
  scopeKey: string,
  goalId: string | null,
  note: GoalActivityNote | null,
): Record<string, unknown> {
  if (!goalId || !note || (!note.currentStep && !note.blockerReason && !note.requiredUserAction)) {
    return { [activityNoteKey(scopeKey)]: null };
  }
  return {
    [activityNoteKey(scopeKey)]: {
      goalId,
      note,
    },
  };
}

export function createChecklistFromTitles(titles: readonly string[]): GoalChecklistItem[] {
  const seen = new Set<string>();
  const items: GoalChecklistItem[] = [];
  for (const raw of titles) {
    const title = raw.trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    items.push({
      id: `item-${randomUUID().slice(0, 8)}`,
      title,
      status: 'pending',
    });
  }
  return items;
}

export function applyChecklistToggle(
  items: readonly GoalChecklistItem[],
  itemId: string,
  done: boolean,
): GoalChecklistItem[] {
  let matched = false;
  const next = items.map((item) => {
    if (item.id !== itemId) return item;
    matched = true;
    const status: ChecklistItemStatus = done ? 'done' : 'pending';
    return { ...item, status };
  });
  if (!matched)
    throw new GoalFaultError('goal_conflict', `Checklist item ${itemId} was not found.`);
  return next;
}

export function readStoredTimer(
  metadata: Readonly<Record<string, unknown>> | undefined,
): StoredTimerState | null {
  const parsed = storedTimerStateSchema.safeParse(metadata?.[TIMER_METADATA_KEY]);
  return parsed.success ? parsed.data : null;
}

export type TimerSyncIntent =
  | { kind: 'observe'; turnEnded?: boolean }
  | { kind: 'reset' }
  | { kind: 'carry'; carrySeconds?: number; preEditTurnStartMs?: number | null }
  | { kind: 'clear' };

export function reconcileTimerState(params: {
  previous: StoredTimerState | null;
  goal: GoalRecord | null;
  codexNativeSeconds?: number | null;
  codexUpdatedAtMs?: number | null;
  sessionKey: string;
  turnStartedAtMs: number | null;
  nowMs: number;
  intent: TimerSyncIntent;
}): { nextStored: StoredTimerState | null; view: GoalTimerView } {
  const {
    previous,
    goal,
    codexNativeSeconds,
    codexUpdatedAtMs,
    sessionKey,
    turnStartedAtMs,
    nowMs,
    intent,
  } = params;

  if (!goal || intent.kind === 'clear') {
    return {
      nextStored: null,
      view: {
        accumulatedSeconds: 0,
        liveSeconds: 0,
        turnStartedAtMs: null,
        serverNowMs: nowMs,
        isTicking: false,
      },
    };
  }

  // Codex native goals store authoritative elapsed turn seconds in SQLite, plus any cross-provider carry-over.
  const currentObjectiveHash = hashGoalObjective(goal.objective);
  if (goal.engine === 'codex-native' && typeof codexNativeSeconds === 'number') {
    let priorCarry = 0;
    if (intent.kind === 'carry' && typeof intent.carrySeconds === 'number') {
      priorCarry = intent.carrySeconds;
    } else if (
      intent.kind !== 'reset' &&
      previous &&
      (previous.goalId === goal.id ||
        (intent.kind === 'carry' && previous.sessionKey === sessionKey) ||
        resolveStoredTimerObjectiveHash(previous) === currentObjectiveHash)
    ) {
      priorCarry = previous.priorCarrySeconds;
    }

    const baseAccumulated = priorCarry + Math.max(0, Math.floor(codexNativeSeconds));
    const isTicking = goal.state === 'active' && turnStartedAtMs !== null;
    const effectiveTurnAnchor =
      isTicking && turnStartedAtMs !== null
        ? Math.max(turnStartedAtMs, codexUpdatedAtMs ?? 0)
        : null;
    const unrecordedTurnSec =
      effectiveTurnAnchor !== null
        ? Math.max(0, Math.floor((nowMs - effectiveTurnAnchor) / 1000))
        : 0;

    const nextStored: StoredTimerState = {
      goalId: goal.id,
      objectiveHash: currentObjectiveHash,
      sessionKey,
      engine: goal.engine,
      accumulatedSeconds: baseAccumulated,
      priorCarrySeconds: priorCarry,
      activeTurnAnchorMs: effectiveTurnAnchor,
      updatedAtMs: nowMs,
    };

    return {
      nextStored,
      view: {
        accumulatedSeconds: baseAccumulated,
        liveSeconds: baseAccumulated + unrecordedTurnSec,
        turnStartedAtMs: effectiveTurnAnchor,
        serverNowMs: nowMs,
        isTicking,
      },
    };
  }

  // Plugin-timed engines (Claude Code, Antigravity, OpenCode, and Plugin-Managed goals).
  let accumulated = 0;
  let existingAnchor: number | null = null;

  const sameTrackedGoal =
    previous !== null && previous.sessionKey === sessionKey && previous.goalId === goal.id;

  const carriedFromEditOrHandoff =
    intent.kind === 'carry' && (typeof intent.carrySeconds === 'number' || previous !== null);

  const sameObjectiveResume =
    previous !== null &&
    previous.sessionKey === sessionKey &&
    resolveStoredTimerObjectiveHash(previous) === currentObjectiveHash &&
    intent.kind !== 'reset';

  if (intent.kind === 'reset') {
    accumulated = 0;
    existingAnchor = null;
  } else if (intent.kind === 'carry' && typeof intent.carrySeconds === 'number') {
    accumulated = Math.max(0, Math.floor(intent.carrySeconds));
    existingAnchor = null;
  } else if (sameTrackedGoal || carriedFromEditOrHandoff || sameObjectiveResume) {
    accumulated = previous?.accumulatedSeconds ?? 0;
    existingAnchor = previous?.activeTurnAnchorMs ?? null;
  }

  // If a mid-turn edit (such as pause or replace) interrupted a running turn before `agent.turn.after` fired,
  // commit the elapsed seconds from that pre-edit turn before adopting the post-edit turn state.
  const preEditTurn =
    intent.kind === 'carry' && intent.preEditTurnStartMs !== undefined
      ? intent.preEditTurnStartMs
      : null;
  if (
    existingAnchor === null &&
    preEditTurn !== null &&
    preEditTurn !== turnStartedAtMs &&
    previous !== null &&
    previous.sessionKey === sessionKey
  ) {
    existingAnchor = preEditTurn;
  }

  const turnEnding = intent.kind === 'observe' && intent.turnEnded === true;
  if (
    existingAnchor === null &&
    turnEnding &&
    goal.state === 'active' &&
    turnStartedAtMs !== null &&
    sameTrackedGoal
  ) {
    existingAnchor = turnStartedAtMs;
  }
  const turnReplaced =
    existingAnchor !== null && turnStartedAtMs !== null && turnStartedAtMs > existingAnchor + 500;

  if (
    existingAnchor !== null &&
    (turnEnding || goal.state !== 'active' || turnStartedAtMs === null || turnReplaced)
  ) {
    const commitUntil = turnReplaced && turnStartedAtMs !== null ? turnStartedAtMs : nowMs;
    const delta = Math.max(0, Math.floor((commitUntil - existingAnchor) / 1000));
    accumulated += delta;
    existingAnchor = null;
  }

  let nextAnchor: number | null = existingAnchor;
  if (goal.state === 'active' && turnStartedAtMs !== null && !turnEnding) {
    if (nextAnchor === null) {
      nextAnchor =
        sameTrackedGoal || intent.kind === 'reset' || intent.kind === 'carry'
          ? turnStartedAtMs
          : Math.max(turnStartedAtMs, nowMs);
    }
  } else {
    nextAnchor = null;
  }

  const liveDelta = nextAnchor !== null ? Math.max(0, Math.floor((nowMs - nextAnchor) / 1000)) : 0;

  const nextStored: StoredTimerState = {
    goalId: goal.id,
    objectiveHash: currentObjectiveHash,
    sessionKey,
    engine: goal.engine,
    accumulatedSeconds: accumulated,
    priorCarrySeconds: 0,
    activeTurnAnchorMs: nextAnchor,
    updatedAtMs: nowMs,
  };

  return {
    nextStored,
    view: {
      accumulatedSeconds: accumulated,
      liveSeconds: accumulated + liveDelta,
      turnStartedAtMs: nextAnchor,
      serverNowMs: nowMs,
      isTicking: nextAnchor !== null,
    },
  };
}

export function timersEqual(a: StoredTimerState | null, b: StoredTimerState | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.goalId === b.goalId &&
    a.objective === undefined &&
    b.objective === undefined &&
    a.objectiveHash === b.objectiveHash &&
    a.sessionKey === b.sessionKey &&
    a.engine === b.engine &&
    a.accumulatedSeconds === b.accumulatedSeconds &&
    a.priorCarrySeconds === b.priorCarrySeconds &&
    a.activeTurnAnchorMs === b.activeTurnAnchorMs
  );
}

export function readStoredHandoff(
  metadata: Readonly<Record<string, unknown>> | undefined,
): StoredHandoffState | null {
  const parsed = storedHandoffStateSchema.safeParse(metadata?.[HANDOFF_METADATA_KEY]);
  return parsed.success ? parsed.data : null;
}

export function computeHandoffCandidate(params: {
  stored: StoredHandoffState | null;
  currentProvider: string;
  currentSessionId: string | null;
  currentGoal: GoalRecord | null;
  destinationIsCodexNative: boolean;
}): GoalHandoffCandidate | null {
  const { stored, currentProvider, currentSessionId, currentGoal, destinationIsCodexNative } =
    params;
  if (currentGoal || !stored) return null;
  const sameSession = stored.provider === currentProvider && stored.sessionId === currentSessionId;
  if (sameSession) return null;

  const canPreserveStoppedCodexState =
    destinationIsCodexNative &&
    (stored.state === 'paused' || stored.state === 'blocked') &&
    (stored.provider === 'claude' ||
      stored.provider === 'antigravity' ||
      stored.engine === 'plugin-managed');

  return {
    fromProvider: stored.provider,
    fromEngine: stored.engine,
    fromSessionId: stored.sessionId,
    objective: stored.objective,
    state: stored.state,
    accumulatedSeconds: stored.accumulatedSeconds,
    checklist: stored.checklist,
    canPreserveStoppedCodexState,
  };
}

const SCOPED_METADATA_PREFIXES = [
  'agent-goal.plugin.',
  'agent-goal.checklist.',
  'agent-goal.note.',
  'agent-goal.completed.',
  'agent-goal.native-cleared.',
] as const;

const SESSION_METADATA_PREFIXES = [
  'agent-goal.claude.paused.',
  'agent-goal.antigravity.ctrl.',
] as const;

/**
 * Prunes orphaned per-session `agent-goal.*` keys from prior session IDs so long-lived agents
 * never accumulate stale goal, checklist, note, or pause records across session resets.
 */
export function buildStaleMetadataCleanupPatch(params: {
  existingMetadata: Readonly<Record<string, unknown>> | undefined;
  activeScopeKey: string;
  activeSessionId: string | null;
}): Record<string, unknown> {
  const { existingMetadata, activeScopeKey, activeSessionId } = params;
  const patch: Record<string, unknown> = {};
  if (!existingMetadata) return patch;

  for (const key of Object.keys(existingMetadata)) {
    if (!key.startsWith('agent-goal.')) continue;
    for (const prefix of SCOPED_METADATA_PREFIXES) {
      if (key.startsWith(prefix) && key.slice(prefix.length) !== activeScopeKey) {
        patch[key] = null;
      }
    }
    for (const prefix of SESSION_METADATA_PREFIXES) {
      if (key.startsWith(prefix) && key.slice(prefix.length) !== (activeSessionId ?? '')) {
        patch[key] = null;
      }
    }
  }
  return patch;
}

export function buildHandoffAndSummaryPatch(params: {
  snapshot: GoalViewSnapshot;
  existingMetadata: Readonly<Record<string, unknown>> | undefined;
  nowMs: number;
}): Record<string, unknown> {
  const { snapshot, existingMetadata, nowMs } = params;
  const patch: Record<string, unknown> = {};

  const currentSummaryRaw = existingMetadata?.[SUMMARY_METADATA_KEY] as
    | Record<string, unknown>
    | undefined;

  // Store zero summary bytes on agents that have no goal; delete any prior summary when cleared.
  if (!snapshot.goal) {
    if (currentSummaryRaw !== undefined) {
      patch[SUMMARY_METADATA_KEY] = null;
    }
  } else {
    const nextSummary = buildMetadataSummary(snapshot, nowMs);
    // Compare the same semantic fields clients observe, independent of JSON
    // key order, write timestamps and in-turn elapsed time.
    if (
      metadataSummaryFingerprint(parseMetadataSummary(currentSummaryRaw)) !==
      metadataSummaryFingerprint(nextSummary)
    ) {
      patch[SUMMARY_METADATA_KEY] = nextSummary;
    }
  }

  const prevHandoff = readStoredHandoff(existingMetadata);
  if (snapshot.goal && snapshot.goal.state !== 'complete') {
    const nextHandoff: StoredHandoffState = {
      provider: snapshot.provider,
      engine: snapshot.goal.engine,
      sessionId: snapshot.sessionId,
      goalId: snapshot.goal.id,
      objective: snapshot.goal.objective,
      state: snapshot.goal.state,
      accumulatedSeconds: snapshot.timer.accumulatedSeconds,
      checklist: snapshot.checklist,
      updatedAtMs: nowMs,
    };
    const unchanged =
      prevHandoff !== null &&
      prevHandoff.provider === nextHandoff.provider &&
      prevHandoff.sessionId === nextHandoff.sessionId &&
      prevHandoff.goalId === nextHandoff.goalId &&
      prevHandoff.objective === nextHandoff.objective &&
      prevHandoff.state === nextHandoff.state &&
      prevHandoff.accumulatedSeconds === nextHandoff.accumulatedSeconds &&
      JSON.stringify(prevHandoff.checklist) === JSON.stringify(nextHandoff.checklist);
    if (!unchanged) {
      patch[HANDOFF_METADATA_KEY] = nextHandoff;
    }
  } else if (
    !snapshot.goal &&
    prevHandoff &&
    prevHandoff.provider === snapshot.provider &&
    prevHandoff.sessionId === snapshot.sessionId
  ) {
    patch[HANDOFF_METADATA_KEY] = null;
  } else if (
    snapshot.goal?.state === 'complete' &&
    prevHandoff &&
    prevHandoff.provider === snapshot.provider &&
    prevHandoff.sessionId === snapshot.sessionId
  ) {
    patch[HANDOFF_METADATA_KEY] = null;
  }

  return patch;
}
