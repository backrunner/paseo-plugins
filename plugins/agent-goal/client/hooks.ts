import { useAgent, useRpc } from '@getpaseo/plugin/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  SUMMARY_METADATA_KEY,
  goalInspectRpc,
  goalMutateRpc,
  interpolateClientElapsedSeconds,
  metadataSummaryFingerprint,
  parseMetadataSummary,
  type GoalFaultCode,
  type GoalMetadataSummary,
  type GoalMutationOperation,
  type GoalTimerView,
  type GoalViewSnapshot,
} from '../shared/contracts';

export function goalQueryKey(agentId: string) {
  return ['agent-goal', 'snapshot', agentId] as const;
}

export function useAgentGoalMeta(agentId: string | undefined): {
  provider: string;
  status: string;
  title: string | null;
  workspaceId: string | null;
  summary: GoalMetadataSummary | null;
  fingerprint: string;
} | null {
  const raw = useAgent(agentId ?? '', (agent) => ({
    provider: agent.provider,
    status: agent.status,
    title: agent.title,
    workspaceId: agent.workspaceId,
    summaryRaw: agent.metadata[SUMMARY_METADATA_KEY],
  }));

  if (!agentId || !raw) return null;
  const summary = parseMetadataSummary(raw.summaryRaw);
  return {
    provider: raw.provider,
    status: raw.status,
    title: raw.title,
    workspaceId: raw.workspaceId,
    summary,
    fingerprint: metadataSummaryFingerprint(summary),
  };
}

export function useGoalController(
  agentId: string | undefined,
  options: { enabled?: boolean; pollWhileRunning?: boolean } = {},
) {
  const { enabled = true, pollWhileRunning = true } = options;
  const queryClient = useQueryClient();
  const inspectGoal = useRpc(goalInspectRpc);
  const mutateGoal = useRpc(goalMutateRpc);
  const meta = useAgentGoalMeta(agentId);

  const isRunning = meta?.status === 'running';
  const hasActiveGoal = (meta?.summary?.hasGoal && meta.summary.state === 'active') || false;

  const query = useQuery({
    queryKey: agentId ? goalQueryKey(agentId) : ['agent-goal', 'disabled'],
    enabled: Boolean(agentId) && enabled,
    staleTime: 2_000,
    queryFn: async () => {
      if (!agentId) throw new Error('Missing agentId');
      return inspectGoal({ agentId });
    },
    refetchInterval: (q) => {
      if (!pollWhileRunning || !isRunning) return false;
      const snap = q.state.data && q.state.data.ok ? q.state.data.snapshot : null;
      const active = (snap?.goal?.state ?? (hasActiveGoal ? 'active' : null)) === 'active';
      return active ? 4_000 : false;
    },
  });

  // Perform a single lightweight check 1.5s after a turn starts when no goal is active yet,
  // catching native `/goal` commands typed directly in chat without polling non-goal turns every 4s.
  useEffect(() => {
    if (!agentId || !enabled || !pollWhileRunning || !isRunning || hasActiveGoal) return;
    const timer = setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: goalQueryKey(agentId) });
    }, 1_500);
    return () => clearTimeout(timer);
  }, [agentId, enabled, pollWhileRunning, isRunning, hasActiveGoal, queryClient]);

  // Invalidate only on actual semantic transitions (never on initial mount or timestamp-only writes).
  const watchToken = `${agentId ?? ''}|${meta?.status ?? ''}|${meta?.provider ?? ''}|${meta?.fingerprint ?? ''}`;
  const prevWatchTokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (!agentId || !enabled) {
      prevWatchTokenRef.current = null;
      return;
    }
    if (prevWatchTokenRef.current === null) {
      prevWatchTokenRef.current = watchToken;
      return;
    }
    if (prevWatchTokenRef.current !== watchToken) {
      prevWatchTokenRef.current = watchToken;
      void queryClient.invalidateQueries({ queryKey: goalQueryKey(agentId) });
    }
  }, [agentId, enabled, watchToken, queryClient]);

  const [lastFault, setLastFault] = useState<GoalFaultCode | null>(null);

  const mutation = useMutation({
    mutationFn: async (input: {
      operation: GoalMutationOperation;
      expectedSessionId?: string | null;
      expectedGoalId?: string | null;
    }) => {
      if (!agentId) throw new Error('Missing agentId');
      return mutateGoal({
        agentId,
        expectedSessionId: input.expectedSessionId,
        expectedGoalId: input.expectedGoalId,
        operation: input.operation,
      });
    },
    onSuccess(result) {
      if (!agentId) return;
      if (result.ok) {
        setLastFault(null);
        queryClient.setQueryData(goalQueryKey(agentId), result);
      } else {
        setLastFault(result.fault);
        if (result.snapshot) {
          queryClient.setQueryData(goalQueryKey(agentId), {
            ok: true as const,
            snapshot: result.snapshot,
          });
        } else {
          void queryClient.invalidateQueries({ queryKey: goalQueryKey(agentId) });
        }
      }
    },
  });

  const data = query.data;
  const snapshot: GoalViewSnapshot | null =
    data && data.ok ? data.snapshot : data && !data.ok && data.snapshot ? data.snapshot : null;
  const fault: GoalFaultCode | null =
    lastFault ?? (data && !data.ok ? data.fault : (snapshot?.warningCode ?? null));

  return {
    meta,
    snapshot,
    dataUpdatedAt: query.dataUpdatedAt,
    fault,
    clearFault: () => setLastFault(null),
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isMutating: mutation.isPending,
    refetch: query.refetch,
    mutate: (operation: GoalMutationOperation) =>
      mutation.mutateAsync({
        operation,
        expectedSessionId: snapshot?.sessionId,
        expectedGoalId: snapshot?.goal?.id ?? null,
      }),
  };
}

/**
 * Clock-skew-safe live elapsed timer hook.
 * Anchors against local receipt time so remote daemon clock differences never shift or freeze the display.
 */
export function useLiveTimerSeconds(
  timer: GoalTimerView | null | undefined,
  summaryFallback: GoalMetadataSummary | null | undefined,
  agentRunning: boolean,
  dataUpdatedAt?: number,
): number {
  const isTicking = Boolean(agentRunning && (timer ? timer.isTicking : summaryFallback?.isTicking));

  const baselineSeconds = timer
    ? agentRunning
      ? timer.liveSeconds
      : timer.accumulatedSeconds
    : summaryFallback
      ? agentRunning && summaryFallback.isTicking
        ? Math.max(summaryFallback.accumulatedSeconds, summaryFallback.liveSecondsAtWrite ?? 0)
        : summaryFallback.accumulatedSeconds
      : 0;

  const anchorRef = useRef<{ baseline: number; serverNow: number; clientReceiptMs: number }>({
    baseline: baselineSeconds,
    serverNow: timer?.serverNowMs ?? summaryFallback?.updatedAtMs ?? 0,
    clientReceiptMs: dataUpdatedAt && dataUpdatedAt > 0 ? dataUpdatedAt : Date.now(),
  });

  const serverStamp = timer?.serverNowMs ?? summaryFallback?.updatedAtMs ?? 0;
  if (
    anchorRef.current.serverNow !== serverStamp ||
    anchorRef.current.baseline !== baselineSeconds
  ) {
    anchorRef.current = {
      baseline: baselineSeconds,
      serverNow: serverStamp,
      clientReceiptMs: Date.now(),
    };
  }

  const [clientNowMs, setClientNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isTicking) return;
    setClientNowMs(Date.now());
    const id = setInterval(() => setClientNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [isTicking, serverStamp, baselineSeconds]);

  if (!isTicking) return baselineSeconds;

  return interpolateClientElapsedSeconds({
    baselineSeconds: anchorRef.current.baseline,
    isTicking: true,
    receivedAtClientMs: anchorRef.current.clientReceiptMs,
    clientNowMs,
  });
}
