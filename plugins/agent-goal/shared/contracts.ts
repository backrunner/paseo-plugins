import { defineRpc, defineSettings } from '@getpaseo/plugin';
import { z } from 'zod';

export const GOAL_TOOL_NAME = 'goal_manager';
export const SUMMARY_METADATA_KEY = 'agent-goal.summary';
export const TIMER_METADATA_KEY = 'agent-goal.timer';
export const HANDOFF_METADATA_KEY = 'agent-goal.handoff';

export const goalEngineKindSchema = z.enum([
  'codex-native',
  'claude-native',
  'antigravity-native',
  'opencode-native',
  'plugin-managed',
]);
export type GoalEngineKind = z.output<typeof goalEngineKindSchema>;

export const goalLifecycleStateSchema = z.enum([
  'active',
  'paused',
  'blocked',
  'usage_limited',
  'budget_limited',
  'complete',
]);
export type GoalLifecycleState = z.output<typeof goalLifecycleStateSchema>;

export const checklistStatusSchema = z.enum([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'blocked',
]);
export type ChecklistItemStatus = z.output<typeof checklistStatusSchema>;

export const goalChecklistItemSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().trim().min(1).max(280),
  status: checklistStatusSchema,
  detail: z.string().trim().max(400).optional(),
});
export type GoalChecklistItem = z.output<typeof goalChecklistItemSchema>;

export const goalActivityNoteSchema = z.object({
  currentStep: z.string().trim().min(1).max(400).optional(),
  isCompletionSummary: z.boolean().optional(),
  blockerReason: z.string().trim().min(1).max(600).optional(),
  requiredUserAction: z.string().trim().min(1).max(600).optional(),
  updatedAtMs: z.number().int().nonnegative(),
});
export type GoalActivityNote = z.output<typeof goalActivityNoteSchema>;

export const goalFaultCodeSchema = z.enum([
  'agent_unavailable',
  'session_changed',
  'goal_conflict',
  'no_active_goal',
  'operation_busy',
  'turn_active',
  'native_unsupported',
  'invalid_objective',
  'invalid_addition',
  'invalid_checklist',
  'delivery_unconfirmed',
  'read_failed',
  'write_failed',
  'handoff_unavailable',
]);
export type GoalFaultCode = z.output<typeof goalFaultCodeSchema>;

export class GoalFaultError extends Error {
  readonly code: GoalFaultCode;

  constructor(code: GoalFaultCode, detail?: string) {
    super(detail ?? code);
    this.name = 'GoalFaultError';
    this.code = code;
  }
}

export const RESERVED_GOAL_COMMAND_WORDS = /^(pause|resume|clear|stop|off|reset|none|cancel)$/i;

export function isValidGoalObjectiveText(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (RESERVED_GOAL_COMMAND_WORDS.test(trimmed)) return false;
  // Allow \t (0x09), \n (0x0A), \r (0x0D); reject other ASCII control characters.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(trimmed)) return false;
  return Array.from(trimmed).length <= 4000;
}

export const goalObjectiveSchema = z
  .string()
  .trim()
  .min(1, 'Objective cannot be empty.')
  .refine(isValidGoalObjectiveText, 'Objective is invalid, reserved, or exceeds 4,000 characters.');

export const goalRecordSchema = z.object({
  id: z.string().min(1),
  objective: z.string().min(1),
  state: goalLifecycleStateSchema,
  engine: goalEngineKindSchema,
  interrupted: z.boolean().optional(),
  nativeRounds: z.number().int().nonnegative().optional(),
  nativeReason: z.string().optional(),
  updatedAtMs: z.number().int().nonnegative().optional(),
});
export type GoalRecord = z.output<typeof goalRecordSchema>;

export const goalTimerViewSchema = z.object({
  accumulatedSeconds: z.number().int().nonnegative(),
  liveSeconds: z.number().int().nonnegative(),
  turnStartedAtMs: z.number().int().nonnegative().nullable(),
  serverNowMs: z.number().int().nonnegative(),
  isTicking: z.boolean(),
});
export type GoalTimerView = z.output<typeof goalTimerViewSchema>;

export const handoffStateSchema = z.enum([
  'active',
  'paused',
  'blocked',
  'usage_limited',
  'budget_limited',
]);
export type HandoffGoalState = z.output<typeof handoffStateSchema>;

export const goalHandoffCandidateSchema = z.object({
  fromProvider: z.string().min(1),
  fromEngine: goalEngineKindSchema,
  fromSessionId: z.string().nullable(),
  objective: z.string().min(1),
  state: handoffStateSchema,
  accumulatedSeconds: z.number().int().nonnegative(),
  checklist: z.array(goalChecklistItemSchema),
  canPreserveStoppedCodexState: z.boolean(),
});
export type GoalHandoffCandidate = z.output<typeof goalHandoffCandidateSchema>;

export const goalViewSnapshotSchema = z.object({
  revision: z.string().optional(),
  agentId: z.string().min(1),
  provider: z.string().min(1),
  sessionId: z.string().nullable(),
  preferredEngine: goalEngineKindSchema,
  nativeAvailable: z.boolean(),
  goal: goalRecordSchema.nullable(),
  checklist: z.array(goalChecklistItemSchema),
  note: goalActivityNoteSchema.nullable(),
  timer: goalTimerViewSchema,
  handoff: goalHandoffCandidateSchema.nullable(),
  footerDismissed: z.boolean().default(false),
  followUpAfterComplete: z.boolean().default(false),
  pendingDelivery: z.boolean(),
  warningCode: goalFaultCodeSchema.optional(),
});
export type GoalViewSnapshot = z.output<typeof goalViewSnapshotSchema>;

export const goalMetadataSummarySchema = z.object({
  // Older daemon snapshots omit this until the next inspection.
  revision: z.string().optional(),
  hasGoal: z.boolean(),
  goalId: z.string().nullable(),
  objectivePreview: z.string().nullable(),
  state: goalLifecycleStateSchema.nullable(),
  interrupted: z.boolean().optional(),
  engine: goalEngineKindSchema,
  currentStep: z.string().nullable(),
  blockerReason: z.string().nullable(),
  checklistDone: z.number().int().nonnegative(),
  checklistTotal: z.number().int().nonnegative(),
  accumulatedSeconds: z.number().int().nonnegative(),
  liveSecondsAtWrite: z.number().int().nonnegative().default(0),
  isTicking: z.boolean().default(false),
  footerDismissed: z.boolean().default(false),
  followUpAfterComplete: z.boolean().default(false),
  updatedAtMs: z.number().int().nonnegative(),
});
export type GoalMetadataSummary = z.output<typeof goalMetadataSummarySchema>;

export const goalMutationOperationSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    objective: goalObjectiveSchema,
    checklistTitles: z.array(z.string().trim().min(1).max(280)).max(24).optional(),
  }),
  z.object({
    type: z.literal('replace'),
    objective: goalObjectiveSchema,
  }),
  z.object({
    type: z.literal('append'),
    addition: z.string().trim().min(1).max(2000),
  }),
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({
    type: z.literal('complete'),
    summary: z.string().trim().max(400).optional(),
  }),
  z.object({
    type: z.literal('block'),
    reason: z.string().trim().min(1).max(600),
    requiredUserAction: z.string().trim().min(1).max(600).optional(),
  }),
  z.object({ type: z.literal('clear') }),
  z.object({ type: z.literal('dismiss_footer') }),
  z.object({
    type: z.literal('handoff'),
    objectiveOverride: goalObjectiveSchema.optional(),
  }),
  z.object({
    type: z.literal('checklist_toggle'),
    itemId: z.string().min(1).max(64),
    done: z.boolean(),
  }),
  z.object({
    type: z.literal('checklist_add'),
    title: z.string().trim().min(1).max(280),
  }),
  z.object({
    type: z.literal('checklist_remove'),
    itemId: z.string().min(1).max(64),
  }),
]);
export type GoalMutationOperation = z.output<typeof goalMutationOperationSchema>;

export const goalRpcResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    snapshot: goalViewSnapshotSchema,
  }),
  z.object({
    ok: z.literal(false),
    fault: goalFaultCodeSchema,
    snapshot: goalViewSnapshotSchema.optional(),
  }),
]);
export type GoalRpcResult = z.output<typeof goalRpcResultSchema>;

export const goalInspectRpc = defineRpc({
  name: 'goal.inspect',
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: goalRpcResultSchema,
});

export const goalMutateRpc = defineRpc({
  name: 'goal.mutate',
  input: z.object({
    agentId: z.string().min(1),
    expectedSessionId: z.string().nullable().optional(),
    expectedGoalId: z.string().nullable().optional(),
    expectedRevision: z.string().optional(),
    operation: goalMutationOperationSchema,
  }),
  output: goalRpcResultSchema,
});

export const workspaceAgentGoalRowSchema = z.object({
  agentId: z.string().min(1),
  agentTitle: z.string().nullable(),
  provider: z.string().min(1),
  agentStatus: z.string(),
  summary: goalMetadataSummarySchema,
});
export type WorkspaceAgentGoalRow = z.output<typeof workspaceAgentGoalRowSchema>;

export const workspaceGoalsInspectRpc = defineRpc({
  name: 'goal.workspace_inspect',
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: z.object({
    rows: z.array(workspaceAgentGoalRowSchema),
  }),
});

export const goalPluginConfigSchema = z.object({
  showComposerPill: z.boolean().default(true),
  showChatFooter: z.boolean().default(true),
  showWorkspaceBadge: z.boolean().default(true),
  autoFallbackToPluginGoal: z.boolean().default(true),
  notifyOnGoalBlockedOrDone: z.boolean().default(true),
});
export type GoalPluginConfig = z.output<typeof goalPluginConfigSchema>;

export const DEFAULT_GOAL_PLUGIN_CONFIG: GoalPluginConfig = goalPluginConfigSchema.parse({});

export const goalPluginSettings = defineSettings({
  id: 'preferences',
  scope: 'host',
  version: 1,
  schema: goalPluginConfigSchema,
});

export function formatElapsedDuration(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Clock-skew-safe client timer interpolation: anchors against `baselineSeconds` at the local
 * client receipt timestamp `receivedAtClientMs`, so remote daemon clock differences never cause
 * backward jumps or frozen timers.
 */
export function interpolateClientElapsedSeconds(params: {
  baselineSeconds: number;
  isTicking: boolean;
  receivedAtClientMs: number;
  clientNowMs: number;
}): number {
  if (!params.isTicking) return Math.max(0, Math.floor(params.baselineSeconds));
  const elapsedSinceReceipt = Math.max(
    0,
    Math.floor((params.clientNowMs - params.receivedAtClientMs) / 1000),
  );
  return Math.max(0, Math.floor(params.baselineSeconds)) + elapsedSinceReceipt;
}

export function canResumeGoalState(
  state: GoalLifecycleState | null | undefined,
  engine: GoalEngineKind,
): boolean {
  if (!state) return false;
  if (state === 'paused') return true;
  if (state === 'blocked') {
    // OpenCode native goals only transition active <-> paused <-> complete; all other engines can resume from blocked.
    return engine !== 'opencode-native';
  }
  if (state === 'usage_limited') {
    return engine === 'codex-native' || engine === 'plugin-managed';
  }
  return false;
}

export function summarizeChecklist(items: readonly GoalChecklistItem[]): {
  done: number;
  total: number;
  inProgressTitle: string | null;
} {
  let done = 0;
  let inProgressTitle: string | null = null;
  for (const item of items) {
    if (item.status === 'done' || item.status === 'skipped') {
      done += 1;
    } else if (item.status === 'in_progress' && inProgressTitle === null) {
      inProgressTitle = item.title;
    }
  }
  return {
    done,
    total: items.length,
    inProgressTitle,
  };
}

export function buildMetadataSummary(
  snapshot: GoalViewSnapshot,
  nowMs = Date.now(),
): GoalMetadataSummary {
  const { goal, checklist, note, timer, preferredEngine } = snapshot;
  const counts = summarizeChecklist(checklist);
  const preview = goal ? truncateGraphemes(goal.objective.replace(/\s+/g, ' ').trim(), 140) : null;
  const activeOrCompletionStep =
    goal?.state === 'complete'
      ? note?.isCompletionSummary
        ? (note.currentStep ?? null)
        : null
      : (note?.currentStep ?? counts.inProgressTitle ?? null);
  return {
    ...(snapshot.revision ? { revision: snapshot.revision } : {}),
    hasGoal: goal !== null,
    goalId: goal?.id ?? null,
    objectivePreview: preview,
    state: goal?.state ?? null,
    ...(goal?.interrupted ? { interrupted: true } : {}),
    engine: goal?.engine ?? preferredEngine,
    currentStep: activeOrCompletionStep,
    blockerReason: note?.blockerReason ?? goal?.nativeReason ?? null,
    checklistDone: counts.done,
    checklistTotal: counts.total,
    accumulatedSeconds: timer.accumulatedSeconds,
    liveSecondsAtWrite: timer.liveSeconds,
    isTicking: timer.isTicking,
    footerDismissed: snapshot.footerDismissed,
    followUpAfterComplete: snapshot.followUpAfterComplete,
    updatedAtMs: nowMs,
  };
}

export function metadataSummaryFingerprint(
  summary: GoalMetadataSummary | null | undefined,
): string {
  if (!summary || !summary.hasGoal) return 'empty';
  // Legacy summaries only expose a preview and counters. New ones also cover
  // the full objective, ordered checklist and notes via the daemon revision.
  return JSON.stringify([
    summary.revision,
    summary.objectivePreview,
    summary.accumulatedSeconds,
    summary.goalId ?? '',
    summary.state ?? '',
    summary.interrupted ? '1' : '0',
    summary.engine,
    summary.checklistDone,
    summary.checklistTotal,
    summary.currentStep ?? '',
    summary.blockerReason ?? '',
    summary.isTicking ? '1' : '0',
    summary.footerDismissed ? '1' : '0',
    summary.followUpAfterComplete ? '1' : '0',
  ]);
}

export function parseMetadataSummary(raw: unknown): GoalMetadataSummary | null {
  const parsed = goalMetadataSummarySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function truncateGraphemes(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}
