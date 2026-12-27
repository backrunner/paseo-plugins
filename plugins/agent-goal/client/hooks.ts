import { useAgent, useHosts, useRpc } from '@getpaseo/plugin/client';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
  SUMMARY_METADATA_KEY,
  goalInspectRpc,
  goalMutateRpc,
  goalMutationOperationSchema,
  interpolateClientElapsedSeconds,
  metadataSummaryFingerprint,
  parseMetadataSummary,
  type GoalFaultCode,
  type GoalMetadataSummary,
  type GoalMutationOperation,
  type GoalRpcResult,
  type GoalTimerView,
  type GoalViewSnapshot,
} from '../shared/contracts';

export function goalQueryKey(agentId: string) {
  return ['agent-goal', 'snapshot', agentId] as const;
}

// The pill, footer and inspector observe the same host cache. Coalesce their
// invalidations and discard any earlier read, even an unfinished initial load.
const pendingRefreshes = new WeakMap<QueryClient, Set<string>>();

function refreshGoal(client: QueryClient, agentId: string) {
  const pending = pendingRefreshes.get(client) ?? new Set<string>();
  if (pending.has(agentId)) return;
  pendingRefreshes.set(client, pending);
  pending.add(agentId);
  void Promise.resolve().then(() => {
    pending.delete(agentId);
    const filter = { queryKey: goalQueryKey(agentId) };
    void client.cancelQueries(filter);
    void client.invalidateQueries(filter);
  });
}

export function useAgentGoalMeta(agentId: string | undefined): {
  hostId: string;
  provider: string;
  status: string;
  title: string | null;
  workspaceId: string | null;
  summary: GoalMetadataSummary | null;
  fingerprint: string;
} | null {
  const raw = useAgent(agentId ?? '', (agent) => ({
    hostId: agent.hostId,
    provider: agent.provider,
    status: agent.status,
    title: agent.title,
    workspaceId: agent.workspaceId,
    summaryRaw: agent.metadata[SUMMARY_METADATA_KEY],
  }));

  if (!agentId || !raw) return null;
  const summary = parseMetadataSummary(raw.summaryRaw);
  return {
    hostId: raw.hostId,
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
  const host = useHosts().find((item) => item.serverId === meta?.hostId);
  const connected = !host || host.status === 'online';

  const isRunning = meta?.status === 'running';
  const hasActiveGoal = (meta?.summary?.hasGoal && meta.summary.state === 'active') || false;

  const query = useQuery({
    queryKey: agentId ? goalQueryKey(agentId) : ['agent-goal', 'disabled'],
    enabled: Boolean(agentId) && enabled && connected,
    staleTime: 2_000,
    refetchOnReconnect: 'always',
    refetchOnMount: (q) => {
      const cached = q.state.data?.snapshot;
      return cached && meta && cached.revision !== meta.summary?.revision ? 'always' : true;
    },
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
    if (!agentId || !enabled || !connected || !pollWhileRunning || !isRunning || hasActiveGoal)
      return;
    const timer = setTimeout(() => {
      refreshGoal(queryClient, agentId);
    }, 1_500);
    return () => clearTimeout(timer);
  }, [agentId, enabled, connected, pollWhileRunning, isRunning, hasActiveGoal, queryClient]);

  // Paseo pushes the persisted revision through useAgent. A reconnect must
  // reconcile even when the host still exposes its pre-disconnect summary.
  const watchToken = JSON.stringify([
    agentId,
    connected,
    meta?.status,
    meta?.provider,
    meta?.fingerprint,
  ]);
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
      if (connected) refreshGoal(queryClient, agentId);
    }
  }, [agentId, enabled, connected, watchToken, queryClient]);

  const [lastFault, setLastFault] = useState<GoalFaultCode | null>(null);

  const mutation = useMutation({
    retry: false,
    networkMode: 'always',
    onMutate: (input) => queryClient.getQueryState(goalQueryKey(input.agentId))?.dataUpdateCount,
    mutationFn: async (input: {
      agentId: string;
      operation: GoalMutationOperation;
      expectedSessionId?: string | null;
      expectedGoalId?: string | null;
      expectedRevision?: string;
    }): Promise<GoalRpcResult> => {
      if (!input.agentId || !connected) return { ok: false, fault: 'agent_unavailable' };
      // A local validation error is definitive. Only transport errors leave delivery uncertain.
      const parsed = goalMutationOperationSchema.safeParse(input.operation);
      if (!parsed.success) {
        const field = parsed.error.issues[0]?.path[0];
        if (field === 'addition') return { ok: false, fault: 'invalid_addition' };
        if (field === 'title' || field === 'checklistTitles') {
          return { ok: false, fault: 'invalid_checklist' };
        }
        return { ok: false, fault: 'invalid_objective' };
      }
      try {
        return await mutateGoal({ ...input, operation: parsed.data });
      } catch {
        // A dropped reply cannot establish whether a native command ran. Only retry reads.
        return { ok: false, fault: 'delivery_unconfirmed' };
      }
    },
    onSuccess(result, input, previousUpdates) {
      const target = input.agentId;
      if (!target) return;
      if (target === agentId) setLastFault(result.ok ? null : result.fault);
      if (result.snapshot) {
        const queryKey = goalQueryKey(target);
        // A slow response can arrive after a different device's edit. Never
        // overwrite a newer read with an acknowledgement of an earlier write.
        const current = queryClient.getQueryState<GoalRpcResult>(queryKey);
        if (current?.dataUpdateCount !== previousUpdates || current?.fetchStatus === 'fetching') {
          if (
            !result.snapshot.revision ||
            current?.data?.snapshot?.revision !== result.snapshot.revision
          ) {
            refreshGoal(queryClient, target);
          }
          return;
        }
        queryClient.setQueryData(queryKey, { ok: true as const, snapshot: result.snapshot });
      } else if (!result.ok && !result.fault.startsWith('invalid_')) {
        refreshGoal(queryClient, target);
      }
    },
  });

  const data = query.data;
  const snapshot: GoalViewSnapshot | null =
    data && data.ok ? data.snapshot : data && !data.ok && data.snapshot ? data.snapshot : null;
  const fault: GoalFaultCode | null =
    lastFault ??
    (query.isError
      ? 'read_failed'
      : data && !data.ok
        ? data.fault
        : (snapshot?.warningCode ?? null));

  return {
    meta,
    // A fresh read can already contain a cleared goal or an empty checklist
    // while the host is still replaying metadata from before a disconnect.
    fallbackSummary: snapshot ? null : (meta?.summary ?? null),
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
        agentId: agentId ?? '',
        operation,
        expectedSessionId: snapshot?.sessionId,
        expectedGoalId: snapshot?.goal?.id ?? null,
        expectedRevision: snapshot?.revision,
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
