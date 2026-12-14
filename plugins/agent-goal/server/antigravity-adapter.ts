import type { PluginHandlerContext } from '@getpaseo/plugin/server';
import { z } from 'zod';
import { GoalFaultError, goalRecordSchema, type GoalRecord } from '../shared/contracts';
import { assertNotAborted } from './abort-utils';

type PaseoAgentRef = ReturnType<PluginHandlerContext['paseo']['agents']['ref']>;

export function antigravityControlMetadataKey(sessionId: string): string {
  return `agent-goal.antigravity.ctrl.${sessionId}`;
}

export const antigravityControlStateSchema = z.object({
  turnId: z.string().min(1),
  pausedGoal: goalRecordSchema.extend({ state: z.enum(['paused', 'blocked']) }).nullable(),
});
export type AntigravityControlState = z.output<typeof antigravityControlStateSchema>;

export interface AntigravityTimelineGoalRead {
  goal: GoalRecord | null;
  commandTurnId?: string;
}

const GOAL_COMMAND_PATTERN = /^\/goal\s+([\s\S]+)$/;
const MARKER_GOAL_COMPLETE = /<!--\s*GOAL_COMPLETE\s*-->\s*$/;
const MARKER_GOAL_CANCELLED = /<!--\s*GOAL_CANCELLED\s*-->\s*$/;

export async function inspectAntigravityTimelineGoal(params: {
  agentRef: PaseoAgentRef;
  sessionId: string;
  signal: AbortSignal;
  specificTurnId?: string;
}): Promise<AntigravityTimelineGoalRead> {
  const { agentRef, sessionId, signal, specificTurnId } = params;

  let page = await agentRef.timeline.refetch({ direction: 'tail', limit: 100 });
  const initialEpoch = page.epoch;
  const activeSegmentStart = (page as typeof page & { activeSegmentStartSeq?: number })
    .activeSegmentStartSeq;

  const turnObservations = new Map<string, { finalAssistantText?: string; hasError?: boolean }>();

  while (true) {
    assertNotAborted(signal);
    if (page.error || page.epoch !== initialEpoch || page.staleCursor || page.gap) {
      throw new GoalFaultError('read_failed', 'Antigravity timeline cursor changed during read.');
    }

    for (let idx = page.entries.length - 1; idx >= 0; idx -= 1) {
      const entry = page.entries[idx];
      if (
        !specificTurnId &&
        activeSegmentStart !== undefined &&
        entry.seqStart < activeSegmentStart
      ) {
        return { goal: null };
      }

      if (
        entry.provider !== 'antigravity' ||
        !entry.turnId ||
        (specificTurnId && entry.turnId !== specificTurnId)
      ) {
        continue;
      }

      let obs = turnObservations.get(entry.turnId);
      if (!obs) {
        obs = {};
        turnObservations.set(entry.turnId, obs);
      }

      const { item } = entry;
      if (item.type === 'assistant_message' && obs.finalAssistantText === undefined) {
        obs.finalAssistantText = item.text;
      } else if (item.type === 'error') {
        obs.hasError = true;
      }

      const rawPrompt =
        item.type === 'user_message'
          ? item.text
          : item.type === 'tool_call'
            ? item.agentMessage?.text
            : undefined;
      const match = rawPrompt?.trim().match(GOAL_COMMAND_PATTERN);
      const extractedObjective = match?.[1]?.trim();
      if (!extractedObjective) continue;

      const replyText = obs.finalAssistantText ?? '';

      if (specificTurnId) {
        if (
          obs.hasError ||
          MARKER_GOAL_COMPLETE.test(replyText) ||
          MARKER_GOAL_CANCELLED.test(replyText)
        ) {
          return { goal: null };
        }
        return {
          commandTurnId: entry.turnId,
          goal: {
            id: entry.turnId,
            objective: extractedObjective,
            state: 'active',
            engine: 'antigravity-native',
          },
        };
      }

      const refreshed = (await agentRef.refresh())?.agent;
      const liveSessionId =
        refreshed?.runtimeInfo?.sessionId ?? refreshed?.persistence?.sessionId ?? null;
      if (refreshed?.provider !== 'antigravity' || liveSessionId !== sessionId) {
        throw new GoalFaultError('session_changed');
      }

      const isTurnCurrentlyRunning =
        refreshed.status === 'running' && refreshed.activeTurn?.turnId === entry.turnId;

      if (activeSegmentStart === undefined && !isTurnCurrentlyRunning) {
        return { goal: null };
      }

      const savedControl = antigravityControlStateSchema.safeParse(
        refreshed.metadata?.[antigravityControlMetadataKey(sessionId)],
      ).data;

      const finishedComplete =
        !isTurnCurrentlyRunning && !obs.hasError && MARKER_GOAL_COMPLETE.test(replyText);

      if (
        !isTurnCurrentlyRunning &&
        savedControl?.turnId === entry.turnId &&
        !(finishedComplete && savedControl.pausedGoal)
      ) {
        return {
          commandTurnId: entry.turnId,
          goal: savedControl.pausedGoal,
        };
      }

      if (!isTurnCurrentlyRunning && !obs.hasError && MARKER_GOAL_CANCELLED.test(replyText)) {
        return {
          commandTurnId: entry.turnId,
          goal: null,
        };
      }

      // If an Antigravity `/goal` turn finished without completion/cancellation markers or an explicit pause,
      // it was interrupted early (e.g., by an incoming user message) and can be resumed.
      const resolvedState = isTurnCurrentlyRunning
        ? 'active'
        : finishedComplete
          ? 'complete'
          : 'paused';

      return {
        commandTurnId: entry.turnId,
        goal: {
          id: entry.turnId,
          objective: extractedObjective,
          state: resolvedState,
          engine: 'antigravity-native',
          ...(resolvedState === 'paused' ? { interrupted: true } : {}),
        },
      };
    }

    if (
      !page.hasOlder ||
      !page.startCursor ||
      (!specificTurnId &&
        (activeSegmentStart === undefined || page.startCursor.seq <= activeSegmentStart))
    ) {
      return { goal: null };
    }

    page = await agentRef.timeline.refetch({
      direction: 'before',
      cursor: page.startCursor,
      limit: 100,
    });
  }
}
