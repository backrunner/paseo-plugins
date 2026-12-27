import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  defineAgentTool,
  type PluginHandlerContext,
  type PluginNotifications,
} from '@getpaseo/plugin/server';
import { z } from 'zod';
import {
  DEFAULT_GOAL_PLUGIN_CONFIG,
  GOAL_TOOL_NAME,
  GoalFaultError,
  SUMMARY_METADATA_KEY,
  TIMER_METADATA_KEY,
  isValidGoalObjectiveText,
  checklistStatusSchema,
  goalObjectiveSchema,
  type GoalActivityNote,
  type GoalChecklistItem,
  type GoalEngineKind,
  type GoalFaultCode,
  type GoalLifecycleState,
  type GoalMutationOperation,
  type GoalPluginConfig,
  type GoalRecord,
  type GoalRpcResult,
  type GoalViewSnapshot,
  type WorkspaceAgentGoalRow,
  buildMetadataSummary,
  parseMetadataSummary,
  summarizeChecklist,
} from '../shared/contracts';
import {
  antigravityControlMetadataKey,
  inspectAntigravityTimelineGoal,
} from './antigravity-adapter';
import { assertNotAborted, createDerivedSignal } from './abort-utils';
import {
  claudePausedMetadataKey,
  claudePausedRecordSchema,
  inspectClaudeTranscriptGoal,
} from './claude-adapter';
import {
  readCodexSqliteGoal,
  resolveCodexSqliteDir,
  seedStoppedCodexThreadGoal,
} from './codex-adapter';
import {
  applyChecklistToggle,
  buildActivityNotePatch,
  buildChecklistPatch,
  buildCompletedGoalMetaPatch,
  buildHandoffAndSummaryPatch,
  buildSessionScopeKey,
  buildStaleMetadataCleanupPatch,
  clearedNativeGoalKey,
  completedGoalMetaKey,
  computeHandoffCandidate,
  createChecklistFromTitles,
  goalRevision,
  pluginGoalKey,
  readStoredActivityNote,
  readStoredChecklist,
  readClearedNativeGoal,
  readStoredCompletedGoalMeta,
  readStoredHandoff,
  readStoredPluginGoal,
  readStoredTimer,
  reconcileTimerState,
  shouldSuppressClearedCompletedGoal,
  timersEqual,
  toPluginGoalRecord,
  visibleActivityNote,
  type StoredCompletedGoalMeta,
  type StoredPluginGoal,
  type TimerSyncIntent,
} from './metadata-store';
import {
  dispatchOpenCodeGoalCommand,
  hasConfiguredOpenCodeServer,
  inspectOpenCodeGoal,
  resolveOpenCodeEndpoint,
} from './opencode-adapter';

type PaseoClient = PluginHandlerContext['paseo'];
type RefreshedAgent = NonNullable<
  Awaited<ReturnType<ReturnType<PaseoClient['agents']['ref']>['refresh']>>
>['agent'];

const providerEnvRecordSchema = z.record(z.string(), z.string()).optional();

interface DeferredNativeDispatch {
  sessionId: string | null;
  turnId: string;
  operation: GoalMutationOperation;
  fault?: GoalFaultCode;
}

interface RawInspection {
  agent: RefreshedAgent;
  sessionId: string | null;
  scopeKey: string;
  preferredEngine: GoalEngineKind;
  nativeAvailable: boolean;
  goal: GoalRecord | null;
  codexNativeSeconds?: number | null;
  codexUpdatedAtMs?: number | null;
  codexHasUnderlyingRow?: boolean;
  antigravityTurnId?: string;
  claudeClearedObjective?: string;
}

interface SnapshotOptions {
  intent?: TimerSyncIntent;
  overrideTurnStartedAtMs?: number | null;
  migratedChecklist?: GoalChecklistItem[];
  migratedNote?: GoalActivityNote | null;
  completedMetaOverride?: StoredCompletedGoalMeta | null;
  extraMetadataPatch?: Record<string, unknown>;
}

const CONFIRM_BACKOFF_MS = [0, 150, 320, 600, 1050, 1600, 2200] as const;

async function writeMetadata(
  paseo: PaseoClient,
  agentId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  try {
    await paseo.agents.ref(agentId).setMetadata(patch as Record<string, never>);
  } catch {
    throw new GoalFaultError('write_failed');
  }
}

export class GoalCoordinator {
  private readonly getConfig: () => GoalPluginConfig;
  private readonly notifications?: PluginNotifications;
  private readonly inFlightAgents = new Set<string>();
  private readonly agentOperations = new Map<string, Promise<unknown>>();
  private readonly turnStartTimes = new Map<string, number>();
  private readonly deferredDispatches = new Map<string, DeferredNativeDispatch>();
  private readonly lastNotifiedState = new Map<string, string>();
  private readonly lifetime = new AbortController();

  constructor(
    options: {
      getConfig?: () => GoalPluginConfig;
      notifications?: PluginNotifications;
    } = {},
  ) {
    this.getConfig = options.getConfig ?? (() => DEFAULT_GOAL_PLUGIN_CONFIG);
    this.notifications = options.notifications;
  }

  get signal(): AbortSignal {
    return this.lifetime.signal;
  }

  dispose(): void {
    this.lifetime.abort();
    this.inFlightAgents.clear();
    this.agentOperations.clear();
    this.turnStartTimes.clear();
    this.deferredDispatches.clear();
    this.lastNotifiedState.clear();
  }

  recordTurnStarted(agentId: string, nowMs = Date.now()): void {
    this.turnStartTimes.set(agentId, nowMs);
  }

  async handleTurnStarted(
    paseo: PaseoClient,
    agentId: string,
    initialMetadata?: Readonly<Record<string, unknown>>,
    nowMs = Date.now(),
  ): Promise<void> {
    this.recordTurnStarted(agentId, nowMs);
    if (this.inFlightAgents.has(agentId)) return;

    const existingSummary = parseMetadataSummary(initialMetadata?.[SUMMARY_METADATA_KEY]);
    if (
      !existingSummary ||
      !existingSummary.hasGoal ||
      existingSummary.state !== 'complete' ||
      existingSummary.followUpAfterComplete
    ) {
      return;
    }

    try {
      await this.inAgentOrder(agentId, this.lifetime.signal, async () => {
        const raw = await this.inspectRaw(paseo, agentId, this.lifetime.signal, false);
        if (!raw.goal || raw.goal.state !== 'complete') {
          await this.finalizeSnapshot(paseo, raw);
          return;
        }
        const nextCompletedMeta: StoredCompletedGoalMeta = {
          goalId: raw.goal.id,
          updatedAtMs: raw.goal.updatedAtMs ?? 0,
          footerDismissed: true,
          followUpAfterComplete: true,
          cleared: false,
        };
        await this.finalizeSnapshot(paseo, raw, {
          completedMetaOverride: nextCompletedMeta,
        });
      });
    } catch {
      // Best-effort follow-up transition check
    }
  }

  recordAgentClosed(agentId: string): void {
    this.turnStartTimes.delete(agentId);
    this.deferredDispatches.delete(agentId);
  }

  async handleTurnEnded(paseo: PaseoClient, agentId: string): Promise<void> {
    const recordedStart = this.turnStartTimes.get(agentId) ?? null;
    this.turnStartTimes.delete(agentId);

    const deferred = this.deferredDispatches.get(agentId);
    if (deferred?.fault) {
      this.deferredDispatches.delete(agentId);
    }

    try {
      await this.inAgentOrder(agentId, this.lifetime.signal, async () => {
        const raw = await this.inspectRaw(paseo, agentId, this.lifetime.signal, false);
        const snapshot = await this.finalizeSnapshot(paseo, raw, {
          intent: { kind: 'observe', turnEnded: true },
          overrideTurnStartedAtMs: recordedStart,
        });

        await this.maybeSendTransitionNotification(raw.agent, snapshot);
      });
    } catch (err) {
      if (!(err instanceof GoalFaultError)) {
        console.warn(
          '[agent-goal] Failed to finalize turn state:',
          err instanceof Error ? err.message : 'UnknownError',
        );
      }
    }
  }

  async inspectRpc(paseo: PaseoClient, agentId: string): Promise<GoalRpcResult> {
    try {
      const snapshot = await this.inspectAndPersist(paseo, agentId, this.lifetime.signal);
      return { ok: true, snapshot };
    } catch (err) {
      if (err instanceof GoalFaultError) {
        return { ok: false, fault: err.code };
      }
      throw err;
    }
  }

  async mutateRpc(
    paseo: PaseoClient,
    input: {
      agentId: string;
      expectedSessionId?: string | null;
      expectedGoalId?: string | null;
      expectedRevision?: string;
      operation: GoalMutationOperation;
    },
  ): Promise<GoalRpcResult> {
    try {
      const snapshot = await this.applyMutation(paseo, input, this.lifetime.signal);
      return { ok: true, snapshot };
    } catch (err) {
      if (err instanceof GoalFaultError) {
        const latest = await this.inspectAndPersist(
          paseo,
          input.agentId,
          this.lifetime.signal,
        ).catch(() => undefined);
        return { ok: false, fault: err.code, ...(latest ? { snapshot: latest } : {}) };
      }
      throw err;
    }
  }

  async inspectWorkspaceRows(
    paseo: PaseoClient,
    workspaceId: string,
  ): Promise<WorkspaceAgentGoalRow[]> {
    const listed = await paseo.agents.list({
      scope: 'active',
      includeBackground: false,
      filter: { workspaceId },
      page: { limit: 50 },
    });
    const rows: WorkspaceAgentGoalRow[] = [];
    for (const entry of listed.entries) {
      const item = entry.agent;
      const existingSummary = parseMetadataSummary(
        (item as { metadata?: Record<string, unknown> }).metadata?.['agent-goal.summary'],
      );
      if (existingSummary) {
        rows.push({
          agentId: item.id,
          agentTitle: item.title ?? null,
          provider: item.provider,
          agentStatus: item.status,
          summary: existingSummary,
        });
        continue;
      }
      const inspected = await this.inspectAndPersist(paseo, item.id, this.lifetime.signal).catch(
        () => null,
      );
      if (inspected) {
        rows.push({
          agentId: item.id,
          agentTitle: item.title ?? null,
          provider: item.provider,
          agentStatus: item.status,
          summary: buildMetadataSummary(inspected),
        });
      }
    }
    return rows;
  }

  // Inspections also persist summaries, timers and handoffs. Order those
  // read-modify-writes with edits without treating a passive read as a busy agent.
  private async inAgentOrder<T>(
    agentId: string,
    signal: AbortSignal,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = this.agentOperations.get(agentId) ?? Promise.resolve();
    const run = () => {
      assertNotAborted(signal);
      return work();
    };
    const current = previous.then(run, run);
    this.agentOperations.set(agentId, current);
    try {
      return await current;
    } finally {
      if (this.agentOperations.get(agentId) === current) this.agentOperations.delete(agentId);
    }
  }

  private async withAgentLock<T>(
    agentId: string,
    signal: AbortSignal,
    work: () => Promise<T>,
  ): Promise<T> {
    if (this.inFlightAgents.has(agentId)) {
      throw new GoalFaultError('operation_busy');
    }
    this.inFlightAgents.add(agentId);
    try {
      return await this.inAgentOrder(agentId, signal, work);
    } finally {
      this.inFlightAgents.delete(agentId);
    }
  }

  private resolveTurnStartMs(agent: RefreshedAgent): number | null {
    if (agent.status === 'running') {
      const parsed = Date.parse(agent.activeTurn?.startedAt ?? '');
      if (Number.isFinite(parsed)) return parsed;
    }
    return this.turnStartTimes.get(agent.id) ?? null;
  }

  private async fetchActiveAgent(paseo: PaseoClient, agentId: string): Promise<RefreshedAgent> {
    const refreshed = await paseo.agents.ref(agentId).refresh();
    const agent = refreshed?.agent;
    if (!agent || agent.archivedAt || agent.providerUnavailable) {
      throw new GoalFaultError('agent_unavailable');
    }
    return agent;
  }

  private async getProviderEnv(
    paseo: PaseoClient,
    provider: string,
  ): Promise<{ env: Record<string, string>; command?: unknown }> {
    const { config } = await paseo.config.get();
    const providerEntry = (
      config.providers as Record<string, { env?: unknown; command?: unknown } | undefined>
    )?.[provider];
    return {
      env: providerEnvRecordSchema.parse(providerEntry?.env) ?? {},
      command: providerEntry?.command,
    };
  }

  private async hasNativeGoalCommand(
    paseo: PaseoClient,
    agentId: string,
    provider: string,
  ): Promise<boolean> {
    try {
      const res = await paseo.agents.ref(agentId).commands();
      if (res.error) return false;
      return res.commands.some(
        (cmd) =>
          cmd.name === 'goal' &&
          (provider === 'claude'
            ? cmd.kind === 'command' || cmd.kind === 'skill'
            : cmd.kind === 'command'),
      );
    } catch {
      return false;
    }
  }

  private async resolvePreferredEngine(
    paseo: PaseoClient,
    agent: RefreshedAgent,
    sessionId: string | null,
    verifyCommands: boolean,
  ): Promise<{ engine: GoalEngineKind; nativeAvailable: boolean }> {
    const config = this.getConfig();
    const fallbackOrThrow = (): { engine: GoalEngineKind; nativeAvailable: boolean } => {
      if (config.autoFallbackToPluginGoal) {
        return { engine: 'plugin-managed', nativeAvailable: false };
      }
      throw new GoalFaultError('native_unsupported');
    };

    if (agent.provider === 'codex') {
      if (verifyCommands && !(await this.hasNativeGoalCommand(paseo, agent.id, 'codex'))) {
        return fallbackOrThrow();
      }
      return { engine: 'codex-native', nativeAvailable: true };
    }

    if (agent.provider === 'claude') {
      if (sessionId && !z.uuid().safeParse(sessionId).success) {
        return fallbackOrThrow();
      }
      if (verifyCommands && !(await this.hasNativeGoalCommand(paseo, agent.id, 'claude'))) {
        return fallbackOrThrow();
      }
      return { engine: 'claude-native', nativeAvailable: true };
    }

    if (agent.provider === 'antigravity') {
      if (verifyCommands && !(await this.hasNativeGoalCommand(paseo, agent.id, 'antigravity'))) {
        return fallbackOrThrow();
      }
      return { engine: 'antigravity-native', nativeAvailable: true };
    }

    if (agent.provider === 'opencode') {
      const { env } = await this.getProviderEnv(paseo, 'opencode');
      if (!hasConfiguredOpenCodeServer(env)) {
        return { engine: 'plugin-managed', nativeAvailable: false };
      }
      if (verifyCommands && !(await this.hasNativeGoalCommand(paseo, agent.id, 'opencode'))) {
        return fallbackOrThrow();
      }
      return { engine: 'opencode-native', nativeAvailable: true };
    }

    return { engine: 'plugin-managed', nativeAvailable: false };
  }

  private async inspectRaw(
    paseo: PaseoClient,
    agentId: string,
    signal: AbortSignal,
    verifyCommands = true,
  ): Promise<RawInspection> {
    const agent = await this.fetchActiveAgent(paseo, agentId);
    const sessionId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
    const scopeKey = buildSessionScopeKey(agent.provider, sessionId, agent.id);
    const { engine: preferredEngine, nativeAvailable } = await this.resolvePreferredEngine(
      paseo,
      agent,
      sessionId,
      verifyCommands,
    );

    const existingPluginGoal = readStoredPluginGoal(agent.metadata, scopeKey);
    const completedMeta = readClearedNativeGoal(agent.metadata, scopeKey);

    try {
      if (preferredEngine === 'codex-native') {
        if (!sessionId) {
          return {
            agent,
            sessionId,
            scopeKey,
            preferredEngine,
            nativeAvailable,
            goal: existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null,
          };
        }
        const { env } = await this.getProviderEnv(paseo, 'codex');
        const sqliteDir = await resolveCodexSqliteDir(env, agent.cwd);
        const codexRead = await readCodexSqliteGoal(sqliteDir, sessionId);
        const visibleCodexGoal = shouldSuppressClearedCompletedGoal(codexRead.goal, completedMeta)
          ? null
          : codexRead.goal;
        return {
          agent,
          sessionId,
          scopeKey,
          preferredEngine,
          nativeAvailable,
          goal:
            visibleCodexGoal ??
            (existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null),
          codexNativeSeconds: visibleCodexGoal ? codexRead.nativeSeconds : null,
          codexUpdatedAtMs: visibleCodexGoal ? codexRead.updatedAtMs : null,
          codexHasUnderlyingRow: Boolean(codexRead.goal),
        };
      }

      if (preferredEngine === 'claude-native') {
        if (!sessionId) {
          return {
            agent,
            sessionId,
            scopeKey,
            preferredEngine,
            nativeAvailable,
            goal: existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null,
          };
        }
        const { env } = await this.getProviderEnv(paseo, 'claude');
        const pausedRecord = claudePausedRecordSchema.safeParse(
          agent.metadata?.[claudePausedMetadataKey(sessionId)],
        ).data;
        const claudeRead = await inspectClaudeTranscriptGoal({
          cwd: agent.cwd,
          claudeConfigDir: env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR,
          sessionId,
          signal,
          pausedRecord,
        });
        const visibleClaudeGoal = shouldSuppressClearedCompletedGoal(claudeRead.goal, completedMeta)
          ? null
          : claudeRead.goal;
        return {
          agent,
          sessionId,
          scopeKey,
          preferredEngine,
          nativeAvailable,
          goal:
            visibleClaudeGoal ??
            (existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null),
          claudeClearedObjective: claudeRead.clearedObjective,
        };
      }

      if (preferredEngine === 'antigravity-native') {
        if (!sessionId) {
          return {
            agent,
            sessionId,
            scopeKey,
            preferredEngine,
            nativeAvailable,
            goal: existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null,
          };
        }
        const agRead = await inspectAntigravityTimelineGoal({
          agentRef: paseo.agents.ref(agent.id),
          sessionId,
          signal,
        });
        const visibleAgGoal = shouldSuppressClearedCompletedGoal(agRead.goal, completedMeta)
          ? null
          : agRead.goal;
        return {
          agent,
          sessionId,
          scopeKey,
          preferredEngine,
          nativeAvailable,
          goal:
            visibleAgGoal ?? (existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null),
          antigravityTurnId: agRead.commandTurnId,
        };
      }

      if (preferredEngine === 'opencode-native') {
        if (!sessionId) {
          return {
            agent,
            sessionId,
            scopeKey,
            preferredEngine,
            nativeAvailable,
            goal: existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null,
          };
        }
        const { env } = await this.getProviderEnv(paseo, 'opencode');
        const endpoint = resolveOpenCodeEndpoint(env);
        const ocGoal = await inspectOpenCodeGoal(endpoint, sessionId, signal);
        const visibleOcGoal = shouldSuppressClearedCompletedGoal(ocGoal, completedMeta)
          ? null
          : ocGoal;
        return {
          agent,
          sessionId,
          scopeKey,
          preferredEngine,
          nativeAvailable,
          goal:
            visibleOcGoal ?? (existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null),
        };
      }

      return {
        agent,
        sessionId,
        scopeKey,
        preferredEngine: 'plugin-managed',
        nativeAvailable: false,
        goal: existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null,
      };
    } catch (err) {
      if (err instanceof GoalFaultError) {
        if (err.code === 'native_unsupported' && this.getConfig().autoFallbackToPluginGoal) {
          return {
            agent,
            sessionId,
            scopeKey,
            preferredEngine: 'plugin-managed',
            nativeAvailable: false,
            goal: existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null,
          };
        }
        throw err;
      }
      assertNotAborted(signal);
      throw new GoalFaultError('read_failed');
    }
  }

  private buildSnapshot(raw: RawInspection, options: SnapshotOptions = {}) {
    const nowMs = Date.now();
    const { agent, sessionId, scopeKey, preferredEngine, nativeAvailable, goal } = raw;
    const turnStartedAtMs =
      options.overrideTurnStartedAtMs !== undefined
        ? options.overrideTurnStartedAtMs
        : this.resolveTurnStartMs(agent);

    const prevTimer = readStoredTimer(agent.metadata);
    const intent: TimerSyncIntent = options.intent ?? { kind: 'observe' };
    const { nextStored: nextTimer, view: timerView } = reconcileTimerState({
      previous: prevTimer,
      goal,
      codexNativeSeconds: raw.codexNativeSeconds,
      codexUpdatedAtMs: raw.codexUpdatedAtMs,
      sessionKey: scopeKey,
      // A new managed timer starts now, even if the current turn started earlier.
      turnStartedAtMs:
        intent.kind === 'reset' && goal?.engine !== 'codex-native' && turnStartedAtMs !== null
          ? nowMs
          : turnStartedAtMs,
      nowMs,
      intent,
    });

    const rawChecklist =
      options.migratedChecklist ?? readStoredChecklist(agent.metadata, scopeKey, goal?.id ?? null);
    const autoCompletedChecklist =
      goal?.state === 'complete' &&
      rawChecklist.some((item) => item.status === 'pending' || item.status === 'in_progress');
    const checklist = autoCompletedChecklist
      ? rawChecklist.map((item) =>
          item.status === 'pending' || item.status === 'in_progress'
            ? { ...item, status: 'done' as const }
            : item,
        )
      : rawChecklist;

    const note =
      options.migratedNote !== undefined
        ? visibleActivityNote(options.migratedNote, goal?.state ?? null)
        : readStoredActivityNote(agent.metadata, scopeKey, goal?.id ?? null, goal?.state ?? null);

    const storedCompletedMeta =
      options.completedMetaOverride !== undefined
        ? options.completedMetaOverride
        : readStoredCompletedGoalMeta(agent.metadata, scopeKey);
    const matchesCompletedGoal =
      goal !== null &&
      goal.state === 'complete' &&
      storedCompletedMeta !== null &&
      !storedCompletedMeta.cleared &&
      storedCompletedMeta.goalId === goal.id;
    const footerDismissed = matchesCompletedGoal ? storedCompletedMeta.footerDismissed : false;
    const followUpAfterComplete = matchesCompletedGoal
      ? storedCompletedMeta.followUpAfterComplete
      : false;

    const storedHandoff = readStoredHandoff(agent.metadata);
    const handoff = computeHandoffCandidate({
      stored: storedHandoff,
      currentProvider: agent.provider,
      currentSessionId: sessionId,
      currentGoal: goal,
      destinationIsCodexNative: preferredEngine === 'codex-native',
    });

    const deferred = this.deferredDispatches.get(agent.id);
    let pendingDelivery = false;
    let warningCode: GoalFaultCode | undefined;
    if (deferred && deferred.sessionId === sessionId) {
      if (deferred.fault) {
        warningCode = deferred.fault;
      } else {
        pendingDelivery = true;
      }
    }

    const snapshot: GoalViewSnapshot = {
      agentId: agent.id,
      provider: agent.provider,
      sessionId,
      preferredEngine,
      nativeAvailable,
      goal,
      checklist,
      note,
      timer: timerView,
      handoff,
      footerDismissed,
      followUpAfterComplete,
      pendingDelivery,
      ...(warningCode ? { warningCode } : {}),
    };

    if (goal) snapshot.revision = goalRevision(snapshot);
    return { snapshot, nowMs, prevTimer, nextTimer, autoCompletedChecklist, storedCompletedMeta };
  }

  private async finalizeSnapshot(
    paseo: PaseoClient,
    raw: RawInspection,
    options: SnapshotOptions = {},
  ): Promise<GoalViewSnapshot> {
    const { agent, sessionId, scopeKey, preferredEngine, goal } = raw;
    const { snapshot, nowMs, prevTimer, nextTimer, autoCompletedChecklist, storedCompletedMeta } =
      this.buildSnapshot(raw, options);
    const metadataPatch: Record<string, unknown> = {
      ...buildStaleMetadataCleanupPatch({
        existingMetadata: agent.metadata,
        activeScopeKey: scopeKey,
        activeSessionId: sessionId,
      }),
      ...(options.extraMetadataPatch ?? {}),
    };
    // A busy provider can reject a new native run. Retire the previous managed
    // goal and its dismissal state only once the new native goal is confirmed.
    if (options.intent?.kind === 'reset' && goal && goal.engine !== 'plugin-managed') {
      for (const key of [
        pluginGoalKey(scopeKey),
        completedGoalMetaKey(scopeKey),
        clearedNativeGoalKey(scopeKey),
      ]) {
        if (agent.metadata?.[key] !== undefined) metadataPatch[key] = null;
      }
    }
    // Clear stale Claude pause record if a new native Claude goal took over in chat
    if (preferredEngine === 'claude-native' && sessionId && goal && goal.state !== 'paused') {
      const pauseKey = claudePausedMetadataKey(sessionId);
      if (agent.metadata?.[pauseKey]) {
        metadataPatch[pauseKey] = null;
      }
    }
    if (!timersEqual(prevTimer, nextTimer)) {
      metadataPatch[TIMER_METADATA_KEY] = nextTimer;
    }
    if (options.migratedChecklist !== undefined || autoCompletedChecklist) {
      Object.assign(
        metadataPatch,
        buildChecklistPatch(scopeKey, goal?.id ?? null, snapshot.checklist),
      );
    }
    if (options.migratedNote !== undefined) {
      Object.assign(
        metadataPatch,
        buildActivityNotePatch(scopeKey, goal?.id ?? null, options.migratedNote),
      );
    }
    if (options.completedMetaOverride !== undefined) {
      // Dismissing a managed follow-up must not resurrect the previous native goal.
      const override = options.completedMetaOverride;
      const legacy = readStoredCompletedGoalMeta(agent.metadata, scopeKey);
      if (override?.cleared || legacy?.cleared) {
        metadataPatch[clearedNativeGoalKey(scopeKey)] = override?.cleared ? override : legacy;
      }
      Object.assign(
        metadataPatch,
        buildCompletedGoalMetaPatch(scopeKey, override?.cleared ? null : override),
      );
    } else if (
      goal &&
      goal.state !== 'complete' &&
      storedCompletedMeta &&
      !storedCompletedMeta.cleared
    ) {
      Object.assign(metadataPatch, buildCompletedGoalMetaPatch(scopeKey, null));
    }

    const handoffAndSummary = buildHandoffAndSummaryPatch({
      snapshot,
      existingMetadata: agent.metadata,
      nowMs,
    });
    Object.assign(metadataPatch, handoffAndSummary);

    const previousStart = this.turnStartTimes.get(agent.id);
    if (Object.keys(metadataPatch).length > 0) {
      await writeMetadata(paseo, agent.id, metadataPatch);
    }
    if (
      options.intent?.kind === 'reset' &&
      goal?.engine !== 'codex-native' &&
      previousStart !== undefined &&
      this.turnStartTimes.get(agent.id) === previousStart
    ) {
      this.turnStartTimes.set(agent.id, nowMs);
    }

    return snapshot;
  }

  async inspectAndPersist(
    paseo: PaseoClient,
    agentId: string,
    signal: AbortSignal,
  ): Promise<GoalViewSnapshot> {
    return this.inAgentOrder(agentId, signal, async () => {
      const raw = await this.inspectRaw(paseo, agentId, signal, true);
      const deferred = this.deferredDispatches.get(agentId);
      if (
        deferred &&
        deferred.sessionId === raw.sessionId &&
        this.operationReflected(deferred.operation, raw.goal)
      ) {
        this.deferredDispatches.delete(agentId);
      }
      return this.finalizeSnapshot(paseo, raw);
    });
  }

  private operationReflected(op: GoalMutationOperation, goal: GoalRecord | null): boolean {
    switch (op.type) {
      case 'start':
      case 'replace':
        return goal !== null && goal.objective === op.objective && goal.state === 'active';
      case 'append':
        return goal !== null && goal.objective.endsWith(op.addition) && goal.state === 'active';
      case 'pause':
        return goal?.state === 'paused' && !goal.interrupted;
      case 'resume':
        return goal?.state === 'active' || goal?.state === 'complete';
      case 'clear':
        return goal === null;
      case 'complete':
        return goal?.state === 'complete';
      case 'block':
        return goal?.state === 'blocked';
      default:
        return false;
    }
  }

  async applyMutation(
    paseo: PaseoClient,
    input: {
      agentId: string;
      expectedSessionId?: string | null;
      expectedGoalId?: string | null;
      expectedRevision?: string;
      operation: GoalMutationOperation;
      source?: 'user' | 'agent';
    },
    signal: AbortSignal,
    deferredContext?: DeferredNativeDispatch,
  ): Promise<GoalViewSnapshot> {
    const { agentId, expectedSessionId, expectedGoalId, operation, source = 'user' } = input;
    const existingDeferred = this.deferredDispatches.get(agentId);
    if (existingDeferred && !existingDeferred.fault && existingDeferred !== deferredContext) {
      throw new GoalFaultError('operation_busy');
    }
    if (!deferredContext) {
      this.deferredDispatches.delete(agentId);
    }

    return this.withAgentLock(agentId, signal, async () => {
      const before = await this.inspectRaw(paseo, agentId, signal, true);
      const editTurnStartMs = this.resolveTurnStartMs(before.agent);

      if (expectedSessionId !== undefined && before.sessionId !== expectedSessionId) {
        throw new GoalFaultError('session_changed');
      }
      if (expectedGoalId !== undefined && (before.goal?.id ?? null) !== expectedGoalId) {
        throw new GoalFaultError('goal_conflict');
      }
      // Native commands can change a goal without updating Paseo metadata first.
      // Compare the freshly observed state without publishing an intermediate write.
      if (
        input.expectedRevision !== undefined &&
        this.buildSnapshot(before).snapshot.revision !== input.expectedRevision
      ) {
        throw new GoalFaultError('goal_conflict');
      }

      const prevChecklist = readStoredChecklist(
        before.agent.metadata,
        before.scopeKey,
        before.goal?.id ?? null,
      );
      const prevNote = readStoredActivityNote(
        before.agent.metadata,
        before.scopeKey,
        before.goal?.id ?? null,
        before.goal?.state ?? null,
      );

      if (operation.type === 'dismiss_footer') {
        if (!before.goal) throw new GoalFaultError('no_active_goal');
        if (before.goal.state !== 'complete') {
          return this.finalizeSnapshot(paseo, before);
        }
        const prevCompletedMeta = readStoredCompletedGoalMeta(
          before.agent.metadata,
          before.scopeKey,
        );
        const completedMeta: StoredCompletedGoalMeta = {
          goalId: before.goal.id,
          updatedAtMs: before.goal.updatedAtMs ?? 0,
          footerDismissed: true,
          followUpAfterComplete:
            prevCompletedMeta?.goalId === before.goal.id
              ? prevCompletedMeta.followUpAfterComplete
              : false,
          cleared: false,
        };
        return this.finalizeSnapshot(paseo, before, {
          completedMetaOverride: completedMeta,
        });
      }

      // Clearing an already-completed goal archives it cleanly in metadata without interrupting any running
      // follow-up turn or injecting noisy `/goal clear` slash commands into the user's chat history.
      if (operation.type === 'clear' && before.goal?.state === 'complete') {
        const tombstone: StoredCompletedGoalMeta | null =
          before.goal.engine !== 'plugin-managed'
            ? {
                goalId: before.goal.id,
                updatedAtMs: before.goal.updatedAtMs ?? 0,
                footerDismissed: true,
                followUpAfterComplete: true,
                cleared: true,
              }
            : null;
        const after = { ...before, goal: null };
        const snapshot = await this.finalizeSnapshot(paseo, after, {
          extraMetadataPatch: { [pluginGoalKey(before.scopeKey)]: null },
          intent: { kind: 'clear' },
          migratedChecklist: [],
          migratedNote: null,
          completedMetaOverride: tombstone,
        });
        await this.maybeSendTransitionNotification(after.agent, snapshot);
        return snapshot;
      }

      // Pure metadata mutations (checklist) work identically across every engine!
      if (
        operation.type === 'checklist_toggle' ||
        operation.type === 'checklist_add' ||
        operation.type === 'checklist_remove'
      ) {
        if (!before.goal) throw new GoalFaultError('no_active_goal');
        let nextChecklist: GoalChecklistItem[];
        if (operation.type === 'checklist_toggle') {
          nextChecklist = applyChecklistToggle(prevChecklist, operation.itemId, operation.done);
        } else if (operation.type === 'checklist_add') {
          if (prevChecklist.length >= 24) {
            throw new GoalFaultError('invalid_checklist', 'Maximum 24 checklist items reached.');
          }
          nextChecklist = [
            ...prevChecklist,
            {
              id: `item-${randomUUID().slice(0, 8)}`,
              title: operation.title.trim(),
              status: 'pending',
            },
          ];
        } else {
          nextChecklist = prevChecklist.filter((item) => item.id !== operation.itemId);
        }
        return this.finalizeSnapshot(paseo, before, {
          migratedChecklist: nextChecklist,
        });
      }

      // Cross-provider handoff adoption
      if (operation.type === 'handoff') {
        return this.executeHandoff(paseo, before, operation.objectiveOverride, signal);
      }

      // When the agent calls `start`, `replace`, or `append` via `goal_manager` during a normal chat or
      // post-completion follow-up turn (no unfinished native `/goal` running), track the new/updated goal
      // directly in Paseo metadata without interrupting the active turn or injecting fake `/goal` messages.
      if (
        source === 'agent' &&
        (operation.type === 'start' ||
          operation.type === 'replace' ||
          operation.type === 'append') &&
        (!before.goal ||
          before.goal.engine === 'plugin-managed' ||
          before.goal.state === 'complete')
      ) {
        const prevTimer = readStoredTimer(before.agent.metadata);
        const carrySeconds =
          before.goal?.engine !== 'plugin-managed' && before.goal?.state === 'complete'
            ? (prevTimer?.accumulatedSeconds ??
              Math.max(0, Math.floor(before.codexNativeSeconds ?? 0)))
            : undefined;
        const tombstone: StoredCompletedGoalMeta | null =
          before.goal && before.goal.engine !== 'plugin-managed' && before.goal.state === 'complete'
            ? {
                goalId: before.goal.id,
                updatedAtMs: before.goal.updatedAtMs ?? 0,
                footerDismissed: true,
                followUpAfterComplete: true,
                cleared: true,
              }
            : null;
        return this.mutatePluginManagedGoal(
          paseo,
          before,
          operation,
          prevChecklist,
          prevNote,
          editTurnStartMs,
          signal,
          {
            seedCompletedNativeGoal:
              before.goal?.engine !== 'plugin-managed' && before.goal?.state === 'complete'
                ? before.goal
                : null,
            carrySeconds,
            completedMetaTombstone: tombstone,
          },
        );
      }

      // If `complete` is called on a native goal via `goal_manager`, finalize checklist & completion note cleanly.
      if (
        source === 'agent' &&
        operation.type === 'complete' &&
        before.goal &&
        before.goal.engine !== 'plugin-managed'
      ) {
        const doneChecklist = prevChecklist.map((item) =>
          item.status === 'pending' || item.status === 'in_progress'
            ? { ...item, status: 'done' as const }
            : item,
        );
        const completionNote: GoalActivityNote | null = operation.summary
          ? {
              currentStep: operation.summary,
              isCompletionSummary: true,
              updatedAtMs: Date.now(),
            }
          : null;
        return this.finalizeSnapshot(paseo, before, {
          migratedChecklist: doneChecklist,
          migratedNote: completionNote,
        });
      }

      // Determine effective target engine for this mutation
      const targetEngine: GoalEngineKind =
        source === 'user' && operation.type === 'start'
          ? before.preferredEngine
          : (before.goal?.engine ?? before.preferredEngine);

      if (targetEngine === 'plugin-managed') {
        return this.mutatePluginManagedGoal(
          paseo,
          before,
          operation,
          prevChecklist,
          prevNote,
          editTurnStartMs,
          signal,
        );
      }

      if (targetEngine === 'codex-native') {
        return this.mutateCodexNativeGoal(
          paseo,
          before,
          operation,
          prevChecklist,
          editTurnStartMs,
          signal,
        );
      }

      if (targetEngine === 'claude-native') {
        return this.mutateClaudeNativeGoal(
          paseo,
          before,
          operation,
          prevChecklist,
          editTurnStartMs,
          signal,
          deferredContext,
        );
      }

      if (targetEngine === 'antigravity-native') {
        return this.mutateAntigravityNativeGoal(
          paseo,
          before,
          operation,
          prevChecklist,
          editTurnStartMs,
          signal,
          deferredContext,
        );
      }

      return this.mutateOpenCodeNativeGoal(
        paseo,
        before,
        operation,
        prevChecklist,
        editTurnStartMs,
        signal,
      );
    });
  }

  private async mutatePluginManagedGoal(
    paseo: PaseoClient,
    before: RawInspection,
    operation: GoalMutationOperation,
    prevChecklist: GoalChecklistItem[],
    prevNote: GoalActivityNote | null,
    editTurnStartMs: number | null,
    signal: AbortSignal,
    followUpSeed?: {
      seedCompletedNativeGoal: GoalRecord | null;
      carrySeconds?: number;
      completedMetaTombstone: StoredCompletedGoalMeta | null;
    },
  ): Promise<GoalViewSnapshot> {
    const existing = followUpSeed?.seedCompletedNativeGoal
      ? null
      : readStoredPluginGoal(before.agent.metadata, before.scopeKey);
    const seedObjective = existing?.objective ?? followUpSeed?.seedCompletedNativeGoal?.objective;
    const nowMs = Date.now();
    let nextGoal: StoredPluginGoal | null = existing;
    let nextChecklist: GoalChecklistItem[] = prevChecklist;
    let nextNote: GoalActivityNote | null = prevNote;
    let timerIntent: TimerSyncIntent =
      followUpSeed?.carrySeconds !== undefined
        ? { kind: 'carry', carrySeconds: followUpSeed.carrySeconds }
        : { kind: 'carry' };

    switch (operation.type) {
      case 'start': {
        nextGoal = {
          id: randomUUID(),
          objective: operation.objective,
          state: 'active',
          updatedAtMs: nowMs,
        };
        nextChecklist = operation.checklistTitles
          ? createChecklistFromTitles(operation.checklistTitles)
          : [];
        nextNote = null;
        timerIntent = { kind: 'reset' };
        break;
      }
      case 'replace': {
        nextGoal = {
          id: existing?.id ?? randomUUID(),
          objective: operation.objective,
          state: 'active',
          updatedAtMs: nowMs,
        };
        nextNote =
          prevNote?.currentStep && !prevNote.isCompletionSummary
            ? { currentStep: prevNote.currentStep, updatedAtMs: nowMs }
            : null;
        timerIntent = existing
          ? { kind: 'carry' }
          : followUpSeed?.carrySeconds !== undefined
            ? { kind: 'carry', carrySeconds: followUpSeed.carrySeconds }
            : { kind: 'reset' };
        break;
      }
      case 'append': {
        if (!seedObjective) throw new GoalFaultError('no_active_goal');
        const combined = `${seedObjective.trimEnd()}\n\n${operation.addition}`;
        if (!goalObjectiveSchema.safeParse(combined).success) {
          throw new GoalFaultError('invalid_objective');
        }
        nextGoal = {
          id: existing?.id ?? randomUUID(),
          objective: combined,
          state: 'active',
          updatedAtMs: nowMs,
        };
        nextNote =
          prevNote?.currentStep && !prevNote.isCompletionSummary
            ? { currentStep: prevNote.currentStep, updatedAtMs: nowMs }
            : null;
        break;
      }
      case 'pause': {
        if (!existing || (existing.state !== 'active' && existing.state !== 'blocked')) {
          throw new GoalFaultError('no_active_goal');
        }
        nextGoal = { ...existing, state: 'paused', updatedAtMs: nowMs };
        break;
      }
      case 'resume': {
        if (
          !existing ||
          (existing.state !== 'paused' &&
            existing.state !== 'blocked' &&
            existing.state !== 'usage_limited')
        ) {
          throw new GoalFaultError('no_active_goal');
        }
        nextGoal = {
          ...existing,
          state: 'active',
          updatedAtMs: nowMs,
        };
        nextNote = prevNote?.currentStep
          ? { currentStep: prevNote.currentStep, updatedAtMs: nowMs }
          : null;
        break;
      }
      case 'complete': {
        if (!existing) throw new GoalFaultError('no_active_goal');
        nextGoal = { ...existing, state: 'complete', updatedAtMs: nowMs };
        nextChecklist = prevChecklist.map((item) =>
          item.status === 'pending' || item.status === 'in_progress'
            ? { ...item, status: 'done' }
            : item,
        );
        nextNote = operation.summary
          ? { currentStep: operation.summary, isCompletionSummary: true, updatedAtMs: nowMs }
          : null;
        break;
      }
      case 'block': {
        if (!existing) throw new GoalFaultError('no_active_goal');
        nextGoal = { ...existing, state: 'blocked', updatedAtMs: nowMs };
        nextNote = {
          ...(prevNote?.currentStep ? { currentStep: prevNote.currentStep } : {}),
          blockerReason: operation.reason,
          ...(operation.requiredUserAction
            ? { requiredUserAction: operation.requiredUserAction }
            : {}),
          updatedAtMs: nowMs,
        };
        break;
      }
      case 'clear': {
        if (!existing) throw new GoalFaultError('no_active_goal');
        nextGoal = null;
        nextChecklist = [];
        nextNote = null;
        timerIntent = { kind: 'clear' };
        break;
      }
      default:
        throw new GoalFaultError('native_unsupported');
    }

    assertNotAborted(signal);
    // Publish the managed goal, details and revision in a single metadata update.
    const after = { ...before, goal: nextGoal ? toPluginGoalRecord(nextGoal) : null };
    const resolvedIntent: TimerSyncIntent =
      timerIntent.kind === 'carry'
        ? { ...timerIntent, preEditTurnStartMs: editTurnStartMs }
        : timerIntent;
    const snapshot = await this.finalizeSnapshot(paseo, after, {
      extraMetadataPatch: { [pluginGoalKey(before.scopeKey)]: nextGoal },
      intent: resolvedIntent,
      migratedChecklist: nextChecklist,
      migratedNote: nextNote,
      ...(followUpSeed?.completedMetaTombstone
        ? { completedMetaOverride: followUpSeed.completedMetaTombstone }
        : nextGoal
          ? { completedMetaOverride: null }
          : {}),
    });
    await this.maybeSendTransitionNotification(after.agent, snapshot);
    return snapshot;
  }

  private async dispatchCodexSlashAndConfirm(params: {
    paseo: PaseoClient;
    agentId: string;
    before: RawInspection;
    slashArg: string;
    previousGoalId?: string;
    expectedCheck: (after: RawInspection) => boolean;
    signal: AbortSignal;
  }): Promise<RawInspection> {
    const { paseo, agentId, before, slashArg, previousGoalId, expectedCheck, signal } = params;
    assertNotAborted(signal);
    await paseo.agents.ref(agentId).send(`/goal ${slashArg}`, { activeTurnBehavior: 'steer' });

    for (const waitMs of CONFIRM_BACKOFF_MS) {
      await sleep(waitMs, undefined, { signal });
      const after = await this.inspectRaw(paseo, agentId, signal, false);
      if (before.sessionId && after.sessionId !== before.sessionId) {
        throw new GoalFaultError('session_changed');
      }
      if (expectedCheck(after) && (!previousGoalId || after.goal?.id !== previousGoalId)) {
        return after;
      }
    }
    throw new GoalFaultError('delivery_unconfirmed');
  }

  private async mutateCodexNativeGoal(
    paseo: PaseoClient,
    before: RawInspection,
    operation: GoalMutationOperation,
    prevChecklist: GoalChecklistItem[],
    editTurnStartMs: number | null,
    signal: AbortSignal,
  ): Promise<GoalViewSnapshot> {
    const agentId = before.agent.id;

    if (operation.type === 'block') {
      if (!before.goal) throw new GoalFaultError('no_active_goal');
      const note: GoalActivityNote = {
        blockerReason: operation.reason,
        ...(operation.requiredUserAction
          ? { requiredUserAction: operation.requiredUserAction }
          : {}),
        updatedAtMs: Date.now(),
      };
      return this.finalizeSnapshot(paseo, before, {
        migratedNote: note,
      });
    }

    if (operation.type === 'start') {
      const initialChecklist = operation.checklistTitles
        ? createChecklistFromTitles(operation.checklistTitles)
        : [];
      let baseInspection = before;
      const oldGoalId = before.goal?.id;
      if (before.codexHasUnderlyingRow) {
        baseInspection = await this.dispatchCodexSlashAndConfirm({
          paseo,
          agentId,
          before,
          slashArg: 'clear',
          expectedCheck: (after) => !after.codexHasUnderlyingRow,
          signal: this.lifetime.signal,
        });
      }
      const after = await this.dispatchCodexSlashAndConfirm({
        paseo,
        agentId,
        before: baseInspection,
        slashArg: operation.objective,
        previousGoalId: oldGoalId,
        expectedCheck: (next) =>
          next.goal?.engine === 'codex-native' &&
          next.goal.objective === operation.objective &&
          next.goal.state === 'active',
        signal: this.lifetime.signal,
      });
      return this.finalizeSnapshot(paseo, after, {
        intent: { kind: 'reset' },
        migratedChecklist: initialChecklist,
        migratedNote: null,
      });
    }

    if (operation.type === 'replace' || operation.type === 'append') {
      if (operation.type === 'append' && !before.goal) {
        throw new GoalFaultError('no_active_goal');
      }
      const prevNote = readStoredActivityNote(
        before.agent.metadata,
        before.scopeKey,
        before.goal?.id ?? null,
        before.goal?.state ?? null,
      );
      const nextObjective =
        operation.type === 'append'
          ? `${before.goal!.objective.trimEnd()}\n\n${operation.addition}`
          : operation.objective;
      if (!goalObjectiveSchema.safeParse(nextObjective).success) {
        throw new GoalFaultError('invalid_objective');
      }
      const after = await this.dispatchCodexSlashAndConfirm({
        paseo,
        agentId,
        before,
        slashArg: nextObjective,
        expectedCheck: (next) =>
          next.goal?.objective === nextObjective && next.goal.state === 'active',
        signal,
      });
      const keepCurrentStep =
        (operation.type === 'append' || before.goal?.objective === nextObjective) &&
        prevNote?.currentStep;
      return this.finalizeSnapshot(paseo, after, {
        intent: { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
        migratedChecklist: prevChecklist,
        migratedNote: keepCurrentStep
          ? { currentStep: prevNote.currentStep, updatedAtMs: Date.now() }
          : null,
      });
    }

    if (operation.type === 'pause' || operation.type === 'resume' || operation.type === 'clear') {
      if (!before.goal) throw new GoalFaultError('no_active_goal');
      if (
        operation.type === 'resume' &&
        before.goal.state !== 'paused' &&
        before.goal.state !== 'blocked' &&
        before.goal.state !== 'usage_limited'
      ) {
        throw new GoalFaultError('no_active_goal');
      }
      const prevNote = readStoredActivityNote(
        before.agent.metadata,
        before.scopeKey,
        before.goal.id,
        before.goal.state,
      );
      const after = await this.dispatchCodexSlashAndConfirm({
        paseo,
        agentId,
        before,
        slashArg: operation.type,
        expectedCheck: (next) => {
          if (operation.type === 'clear') return next.goal === null;
          if (operation.type === 'pause') return next.goal?.state === 'paused';
          return next.goal?.state === 'active';
        },
        signal,
      });
      return this.finalizeSnapshot(paseo, after, {
        intent:
          operation.type === 'clear'
            ? { kind: 'clear' }
            : { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
        migratedChecklist: operation.type === 'clear' ? [] : prevChecklist,
        ...(operation.type === 'clear'
          ? { migratedNote: null }
          : operation.type === 'resume'
            ? {
                migratedNote: prevNote?.currentStep
                  ? { currentStep: prevNote.currentStep, updatedAtMs: Date.now() }
                  : null,
              }
            : {}),
      });
    }

    throw new GoalFaultError('native_unsupported');
  }

  private async mutateClaudeNativeGoal(
    paseo: PaseoClient,
    before: RawInspection,
    operation: GoalMutationOperation,
    prevChecklist: GoalChecklistItem[],
    editTurnStartMs: number | null,
    signal: AbortSignal,
    deferredContext?: DeferredNativeDispatch,
  ): Promise<GoalViewSnapshot> {
    const agentId = before.agent.id;
    const activeTurnId = before.agent.activeTurn?.turnId ?? null;
    if (deferredContext && activeTurnId && activeTurnId !== deferredContext.turnId) {
      throw new GoalFaultError('turn_active');
    }

    const sendClaudeSlash = async (
      slashArg: string,
      expectedCheck: (after: RawInspection) => boolean,
      allowInterrupt: boolean,
    ): Promise<RawInspection> => {
      const latestAgent = await this.fetchActiveAgent(paseo, agentId);
      const currentTurn = latestAgent.activeTurn?.turnId ?? null;
      if (!allowInterrupt && (latestAgent.status === 'running' || currentTurn)) {
        throw new GoalFaultError('turn_active');
      }
      const useInterrupt = allowInterrupt && Boolean(currentTurn);
      await paseo.agents.ref(agentId).send(`/goal ${slashArg}`, {
        activeTurnBehavior: useInterrupt ? 'interrupt' : 'steer',
      });
      const confirmSignal = useInterrupt ? this.lifetime.signal : signal;
      for (const waitMs of CONFIRM_BACKOFF_MS) {
        await sleep(waitMs, undefined, { signal: confirmSignal });
        const after = await this.inspectRaw(paseo, agentId, confirmSignal, false);
        if (before.sessionId && after.sessionId !== before.sessionId) {
          throw new GoalFaultError('session_changed');
        }
        if (expectedCheck(after)) return after;
      }
      throw new GoalFaultError('delivery_unconfirmed');
    };

    const allowInterrupt =
      Boolean(deferredContext) || operation.type === 'pause' || operation.type === 'clear';

    if (operation.type === 'start' || operation.type === 'replace' || operation.type === 'append') {
      if (operation.type === 'append' && !before.goal) {
        throw new GoalFaultError('no_active_goal');
      }
      const prevNote = readStoredActivityNote(
        before.agent.metadata,
        before.scopeKey,
        before.goal?.id ?? null,
        before.goal?.state ?? null,
      );
      const targetObjective = (
        operation.type === 'append'
          ? `${before.goal!.objective.trimEnd()}\n\n${operation.addition}`
          : operation.objective
      ).trim();
      if (!isValidGoalObjectiveText(targetObjective)) {
        throw new GoalFaultError('invalid_objective');
      }
      const after = await sendClaudeSlash(
        targetObjective,
        (next) => next.goal?.objective === targetObjective && next.goal.id !== before.goal?.id,
        Boolean(deferredContext),
      );
      const checklistToSave =
        operation.type === 'start'
          ? operation.checklistTitles
            ? createChecklistFromTitles(operation.checklistTitles)
            : []
          : prevChecklist;
      const keepCurrentStep =
        operation.type === 'append' && prevNote?.currentStep
          ? { currentStep: prevNote.currentStep, updatedAtMs: Date.now() }
          : null;
      return this.finalizeSnapshot(paseo, after, {
        intent:
          operation.type === 'start'
            ? { kind: 'reset' }
            : { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
        migratedChecklist: checklistToSave,
        migratedNote: keepCurrentStep,
      });
    }

    if (operation.type === 'pause') {
      if (!before.goal || !before.sessionId || before.goal.state !== 'active') {
        throw new GoalFaultError('no_active_goal');
      }
      const pausedPayload = { ...before.goal, state: 'paused' as const };
      await writeMetadata(paseo, agentId, {
        [claudePausedMetadataKey(before.sessionId)]: pausedPayload,
      });
      const after = await sendClaudeSlash(
        'clear',
        (next) => next.goal?.state === 'paused' && next.goal.id === before.goal?.id,
        true,
      );
      return this.finalizeSnapshot(paseo, after, {
        intent: { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
        migratedChecklist: prevChecklist,
      });
    }

    if (operation.type === 'resume') {
      if (
        !before.goal ||
        !before.sessionId ||
        (before.goal.state !== 'paused' && before.goal.state !== 'blocked')
      ) {
        throw new GoalFaultError('no_active_goal');
      }
      const prevNote = readStoredActivityNote(
        before.agent.metadata,
        before.scopeKey,
        before.goal.id,
        before.goal.state,
      );
      const resumeObjective = before.goal.objective.trim();
      const after = await sendClaudeSlash(
        resumeObjective,
        (next) => next.goal?.objective === resumeObjective && next.goal.state === 'active',
        Boolean(deferredContext),
      );
      return this.finalizeSnapshot(paseo, after, {
        intent: { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
        migratedChecklist: prevChecklist,
        migratedNote: prevNote?.currentStep
          ? { currentStep: prevNote.currentStep, updatedAtMs: Date.now() }
          : null,
      });
    }

    if (operation.type === 'clear') {
      if (!before.goal || !before.sessionId) throw new GoalFaultError('no_active_goal');
      const wasPaused = before.goal.state === 'paused';
      const after = wasPaused
        ? { ...before, goal: null }
        : await sendClaudeSlash(
            'clear',
            (next) => next.goal === null && next.claudeClearedObjective === before.goal?.objective,
            allowInterrupt,
          );
      return this.finalizeSnapshot(paseo, after, {
        extraMetadataPatch: { [claudePausedMetadataKey(before.sessionId)]: null },
        intent: { kind: 'clear' },
        migratedChecklist: [],
        migratedNote: null,
      });
    }

    if (operation.type === 'block') {
      if (!before.goal) throw new GoalFaultError('no_active_goal');
      return this.finalizeSnapshot(paseo, before, {
        migratedNote: {
          blockerReason: operation.reason,
          ...(operation.requiredUserAction
            ? { requiredUserAction: operation.requiredUserAction }
            : {}),
          updatedAtMs: Date.now(),
        },
      });
    }

    throw new GoalFaultError('native_unsupported');
  }

  private async mutateAntigravityNativeGoal(
    paseo: PaseoClient,
    before: RawInspection,
    operation: GoalMutationOperation,
    prevChecklist: GoalChecklistItem[],
    editTurnStartMs: number | null,
    signal: AbortSignal,
    deferredContext?: DeferredNativeDispatch,
  ): Promise<GoalViewSnapshot> {
    const agentId = before.agent.id;
    if (!before.sessionId) throw new GoalFaultError('agent_unavailable');
    const sessionId = before.sessionId;
    const handle = paseo.agents.ref(agentId);

    const launchAntigravityGoal = async (objective: string): Promise<RawInspection> => {
      const latest = await this.fetchActiveAgent(paseo, agentId);
      const liveTurnId = latest.activeTurn?.turnId ?? null;
      const allowInterrupt = Boolean(deferredContext);
      if (!allowInterrupt && (latest.status === 'running' || liveTurnId)) {
        throw new GoalFaultError('turn_active');
      }
      const messageId = randomUUID();
      const useInterrupt = allowInterrupt && Boolean(liveTurnId);
      await handle.send(`/goal ${objective}`, {
        messageId,
        activeTurnBehavior: useInterrupt ? 'interrupt' : 'steer',
      });
      const confirmSignal = useInterrupt ? this.lifetime.signal : signal;
      for (const waitMs of CONFIRM_BACKOFF_MS) {
        await sleep(waitMs, undefined, { signal: confirmSignal });
        const after = await this.inspectRaw(paseo, agentId, confirmSignal, false);
        if (
          after.antigravityTurnId === `acp:${messageId}` &&
          after.goal?.objective === objective &&
          !after.goal.interrupted
        ) {
          return after;
        }
      }
      throw new GoalFaultError('delivery_unconfirmed');
    };

    if (operation.type === 'start' || operation.type === 'replace' || operation.type === 'append') {
      if (operation.type === 'append' && !before.goal) {
        throw new GoalFaultError('no_active_goal');
      }
      const prevNote = readStoredActivityNote(
        before.agent.metadata,
        before.scopeKey,
        before.goal?.id ?? null,
        before.goal?.state ?? null,
      );
      const nextObjective =
        operation.type === 'append'
          ? `${before.goal!.objective.trimEnd()}\n\n${operation.addition}`
          : operation.objective;
      if (!goalObjectiveSchema.safeParse(nextObjective).success) {
        throw new GoalFaultError('invalid_objective');
      }
      const after = await launchAntigravityGoal(nextObjective);
      const nextChecklist =
        operation.type === 'start'
          ? operation.checklistTitles
            ? createChecklistFromTitles(operation.checklistTitles)
            : []
          : prevChecklist;
      const keepCurrentStep =
        operation.type === 'append' && prevNote?.currentStep
          ? { currentStep: prevNote.currentStep, updatedAtMs: Date.now() }
          : null;
      return this.finalizeSnapshot(paseo, after, {
        intent:
          operation.type === 'start'
            ? { kind: 'reset' }
            : { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
        migratedChecklist: nextChecklist,
        migratedNote: keepCurrentStep,
      });
    }

    if (operation.type === 'resume') {
      if (!before.goal || (before.goal.state !== 'paused' && before.goal.state !== 'blocked')) {
        throw new GoalFaultError('no_active_goal');
      }
      const prevNote = readStoredActivityNote(
        before.agent.metadata,
        before.scopeKey,
        before.goal.id,
        before.goal.state,
      );
      const after = await launchAntigravityGoal(before.goal.objective);
      return this.finalizeSnapshot(paseo, after, {
        intent: { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
        migratedChecklist: prevChecklist,
        migratedNote: prevNote?.currentStep
          ? { currentStep: prevNote.currentStep, updatedAtMs: Date.now() }
          : null,
      });
    }

    if (operation.type === 'pause' || operation.type === 'clear') {
      if (!before.goal || !before.antigravityTurnId) {
        throw new GoalFaultError('no_active_goal');
      }
      const { interrupted: _ignored, ...cleanGoal } = before.goal;
      const pausedGoal =
        operation.type === 'pause' ? ({ ...cleanGoal, state: 'paused' } as const) : null;

      await writeMetadata(paseo, agentId, {
        [antigravityControlMetadataKey(sessionId)]: {
          turnId: before.antigravityTurnId,
          pausedGoal,
        },
      });

      if (before.goal.state === 'active') {
        const current = await this.fetchActiveAgent(paseo, agentId);
        if (current.activeTurn?.turnId === before.antigravityTurnId) {
          await handle.reload();
        }
      }

      const after = await this.inspectRaw(paseo, agentId, this.lifetime.signal, false);
      return this.finalizeSnapshot(paseo, after, {
        intent:
          operation.type === 'clear'
            ? { kind: 'clear' }
            : { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
        migratedChecklist: operation.type === 'clear' ? [] : prevChecklist,
        ...(operation.type === 'clear' ? { migratedNote: null } : {}),
      });
    }

    if (operation.type === 'block') {
      if (!before.goal || !before.antigravityTurnId) {
        throw new GoalFaultError('no_active_goal');
      }
      const { interrupted: _ignored, ...cleanGoal } = before.goal;
      await writeMetadata(paseo, agentId, {
        [antigravityControlMetadataKey(sessionId)]: {
          turnId: before.antigravityTurnId,
          pausedGoal: { ...cleanGoal, state: 'blocked' as const },
        },
      });
      const after = await this.inspectRaw(paseo, agentId, signal, false);
      const snapshot = await this.finalizeSnapshot(paseo, after, {
        migratedNote: {
          blockerReason: operation.reason,
          ...(operation.requiredUserAction
            ? { requiredUserAction: operation.requiredUserAction }
            : {}),
          updatedAtMs: Date.now(),
        },
      });
      await this.maybeSendTransitionNotification(after.agent, snapshot);
      return snapshot;
    }

    throw new GoalFaultError('native_unsupported');
  }

  private async mutateOpenCodeNativeGoal(
    paseo: PaseoClient,
    before: RawInspection,
    operation: GoalMutationOperation,
    prevChecklist: GoalChecklistItem[],
    editTurnStartMs: number | null,
    signal: AbortSignal,
  ): Promise<GoalViewSnapshot> {
    if (!before.sessionId) throw new GoalFaultError('agent_unavailable');
    const { env } = await this.getProviderEnv(paseo, 'opencode');
    const endpoint = resolveOpenCodeEndpoint(env);

    if (operation.type === 'block') {
      if (!before.goal) throw new GoalFaultError('no_active_goal');
      return this.finalizeSnapshot(paseo, before, {
        migratedNote: {
          blockerReason: operation.reason,
          ...(operation.requiredUserAction
            ? { requiredUserAction: operation.requiredUserAction }
            : {}),
          updatedAtMs: Date.now(),
        },
      });
    }

    let cmd: 'set' | 'pause' | 'resume' | 'clear';
    let targetObjective: string | undefined;

    if (operation.type === 'start' || operation.type === 'replace') {
      cmd = 'set';
      targetObjective = operation.objective;
    } else if (operation.type === 'append') {
      if (!before.goal) throw new GoalFaultError('no_active_goal');
      cmd = 'set';
      targetObjective = `${before.goal.objective.trimEnd()}\n\n${operation.addition}`;
    } else if (
      operation.type === 'pause' ||
      operation.type === 'resume' ||
      operation.type === 'clear'
    ) {
      if (!before.goal) throw new GoalFaultError('no_active_goal');
      cmd = operation.type;
    } else {
      throw new GoalFaultError('native_unsupported');
    }

    await dispatchOpenCodeGoalCommand({
      endpoint,
      sessionId: before.sessionId,
      commandKind: cmd,
      objective: targetObjective,
      signal,
    });

    for (const waitMs of CONFIRM_BACKOFF_MS) {
      await sleep(waitMs, undefined, { signal });
      const after = await this.inspectRaw(paseo, before.agent.id, signal, false);
      const matched =
        cmd === 'set'
          ? after.goal !== null &&
            after.goal.objective === targetObjective &&
            after.goal.id !== before.goal?.id
          : cmd === 'clear'
            ? after.goal === null
            : cmd === 'pause'
              ? after.goal?.state === 'paused'
              : after.goal?.state === 'active';
      if (matched) {
        const nextChecklist =
          operation.type === 'start'
            ? operation.checklistTitles
              ? createChecklistFromTitles(operation.checklistTitles)
              : []
            : operation.type === 'clear'
              ? []
              : prevChecklist;
        return this.finalizeSnapshot(paseo, after, {
          intent:
            operation.type === 'start'
              ? { kind: 'reset' }
              : operation.type === 'clear'
                ? { kind: 'clear' }
                : { kind: 'carry', preEditTurnStartMs: editTurnStartMs },
          migratedChecklist: nextChecklist,
          ...(operation.type !== 'pause' ? { migratedNote: null } : {}),
        });
      }
    }

    throw new GoalFaultError('delivery_unconfirmed');
  }

  private async executeHandoff(
    paseo: PaseoClient,
    before: RawInspection,
    objectiveOverride: string | undefined,
    signal: AbortSignal,
  ): Promise<GoalViewSnapshot> {
    if (before.goal) throw new GoalFaultError('goal_conflict');
    const storedHandoff = readStoredHandoff(before.agent.metadata);
    const candidate = computeHandoffCandidate({
      stored: storedHandoff,
      currentProvider: before.agent.provider,
      currentSessionId: before.sessionId,
      currentGoal: before.goal,
      destinationIsCodexNative: before.preferredEngine === 'codex-native',
    });
    if (!candidate) throw new GoalFaultError('handoff_unavailable');

    const objective = (objectiveOverride ?? candidate.objective).trim();
    if (!goalObjectiveSchema.safeParse(objective).success) {
      throw new GoalFaultError('invalid_objective');
    }

    // Preserve paused or blocked state into Codex when supported
    if (
      before.preferredEngine === 'codex-native' &&
      candidate.canPreserveStoppedCodexState &&
      (candidate.state === 'paused' || candidate.state === 'blocked')
    ) {
      let threadId = before.sessionId;
      if (!threadId) {
        for (const waitMs of [150, 350, 750, 1400]) {
          await sleep(waitMs, undefined, { signal });
          const refreshed = await this.fetchActiveAgent(paseo, before.agent.id);
          threadId = refreshed.runtimeInfo?.sessionId ?? refreshed.persistence?.sessionId ?? null;
          if (threadId) break;
        }
      }
      if (!threadId) throw new GoalFaultError('handoff_unavailable');

      const { env, command } = await this.getProviderEnv(paseo, 'codex');
      await seedStoppedCodexThreadGoal({
        cwd: before.agent.cwd,
        env,
        commandConfig: command,
        threadId,
        objective,
        status: candidate.state,
        signal,
        verifyStillEmpty: async () => {
          const check = await this.inspectRaw(paseo, before.agent.id, signal, false);
          if (check.goal) throw new GoalFaultError('goal_conflict');
        },
      });

      const after = await this.inspectRaw(paseo, before.agent.id, signal, false);
      if (after.goal?.state !== candidate.state) {
        throw new GoalFaultError('delivery_unconfirmed');
      }
      return this.finalizeSnapshot(paseo, after, {
        intent: { kind: 'carry', carrySeconds: candidate.accumulatedSeconds },
        migratedChecklist: candidate.checklist,
      });
    }

    // For plugin-managed destination, preserve exact state (including paused/blocked) directly!
    if (before.preferredEngine === 'plugin-managed') {
      const nowMs = Date.now();
      const newPluginGoal: StoredPluginGoal = {
        id: randomUUID(),
        objective,
        state: candidate.state,
        updatedAtMs: nowMs,
      };
      const after = { ...before, goal: toPluginGoalRecord(newPluginGoal) };
      return this.finalizeSnapshot(paseo, after, {
        extraMetadataPatch: { [pluginGoalKey(before.scopeKey)]: newPluginGoal },
        intent: { kind: 'carry', carrySeconds: candidate.accumulatedSeconds },
        migratedChecklist: candidate.checklist,
      });
    }

    // Active handoff into Codex, Claude Code, Antigravity, or OpenCode
    const started = await this.applyMutationWithoutLock(
      paseo,
      before,
      { type: 'replace', objective },
      candidate.checklist,
      candidate.accumulatedSeconds,
      signal,
    );
    return started;
  }

  private async applyMutationWithoutLock(
    paseo: PaseoClient,
    before: RawInspection,
    operation: Extract<GoalMutationOperation, { type: 'replace' }>,
    carryChecklist: GoalChecklistItem[],
    carrySeconds: number,
    signal: AbortSignal,
  ): Promise<GoalViewSnapshot> {
    const editTurnStartMs = this.resolveTurnStartMs(before.agent);
    let snapshot: GoalViewSnapshot;
    if (before.preferredEngine === 'codex-native') {
      snapshot = await this.mutateCodexNativeGoal(
        paseo,
        before,
        operation,
        carryChecklist,
        editTurnStartMs,
        signal,
      );
    } else if (before.preferredEngine === 'claude-native') {
      snapshot = await this.mutateClaudeNativeGoal(
        paseo,
        before,
        operation,
        carryChecklist,
        editTurnStartMs,
        signal,
      );
    } else if (before.preferredEngine === 'antigravity-native') {
      snapshot = await this.mutateAntigravityNativeGoal(
        paseo,
        before,
        operation,
        carryChecklist,
        editTurnStartMs,
        signal,
      );
    } else {
      snapshot = await this.mutateOpenCodeNativeGoal(
        paseo,
        before,
        operation,
        carryChecklist,
        editTurnStartMs,
        signal,
      );
    }
    const rawAfter = await this.inspectRaw(paseo, before.agent.id, signal, false);
    return this.finalizeSnapshot(paseo, rawAfter, {
      intent: { kind: 'carry', carrySeconds },
      migratedChecklist: carryChecklist,
    });
  }

  async reportAgentProgress(params: {
    paseo: PaseoClient;
    agentId: string;
    goalId: string;
    currentStep?: string;
    blockerReason?: string;
    requiredUserAction?: string;
    checklist?: {
      id?: string;
      title: string;
      status: z.output<typeof checklistStatusSchema>;
      detail?: string;
    }[];
    signal: AbortSignal;
  }): Promise<GoalViewSnapshot> {
    const {
      paseo,
      agentId,
      goalId,
      currentStep,
      blockerReason,
      requiredUserAction,
      checklist,
      signal,
    } = params;

    return this.withAgentLock(agentId, signal, async () => {
      const before = await this.inspectRaw(paseo, agentId, signal, false);
      if (!before.goal) throw new GoalFaultError('no_active_goal');
      if (before.goal.id !== goalId) throw new GoalFaultError('goal_conflict');

      const nowMs = Date.now();
      const prevNote = readStoredActivityNote(
        before.agent.metadata,
        before.scopeKey,
        before.goal.id,
        before.goal.state,
      );

      const nextNote: GoalActivityNote = {
        ...(currentStep !== undefined
          ? { currentStep }
          : prevNote?.currentStep
            ? { currentStep: prevNote.currentStep }
            : {}),
        ...(blockerReason !== undefined
          ? { blockerReason }
          : before.goal.state === 'blocked' && prevNote?.blockerReason
            ? { blockerReason: prevNote.blockerReason }
            : {}),
        ...(requiredUserAction !== undefined
          ? { requiredUserAction }
          : before.goal.state === 'blocked' && prevNote?.requiredUserAction
            ? { requiredUserAction: prevNote.requiredUserAction }
            : {}),
        updatedAtMs: nowMs,
      };

      let nextChecklist: GoalChecklistItem[] | undefined;
      if (checklist) {
        nextChecklist = checklist.slice(0, 24).map((item, index) => ({
          id: item.id?.trim() || `step-${index + 1}`,
          title: item.title.trim(),
          status: item.status,
          ...(item.detail?.trim() ? { detail: item.detail.trim() } : {}),
        }));
      }

      return this.finalizeSnapshot(paseo, before, {
        migratedNote: nextNote,
        ...(nextChecklist ? { migratedChecklist: nextChecklist } : {}),
      });
    });
  }

  scheduleDeferredTurnMutation(params: {
    paseo: PaseoClient;
    agentId: string;
    operation: GoalMutationOperation;
    signal: AbortSignal;
  }): Promise<{ accepted: boolean; snapshot?: GoalViewSnapshot; fault?: GoalFaultCode }> {
    const { paseo, agentId, operation, signal } = params;
    return this.withAgentLock(agentId, signal, async () => {
      const existing = this.deferredDispatches.get(agentId);
      if (existing && !existing.fault) {
        throw new GoalFaultError('operation_busy');
      }
      const before = await this.inspectRaw(paseo, agentId, signal, true);
      const turnId = before.agent.activeTurn?.turnId;
      if (!turnId) {
        throw new GoalFaultError('agent_unavailable');
      }

      const dispatch: DeferredNativeDispatch = {
        sessionId: before.sessionId,
        turnId,
        operation,
      };
      this.deferredDispatches.set(agentId, dispatch);
      const expectedSessionId = before.sessionId;
      const expectedGoalId = before.goal?.id ?? null;

      void sleep(320, undefined, { signal: this.lifetime.signal })
        .then(async () => {
          await this.applyMutation(
            paseo,
            {
              agentId,
              expectedSessionId,
              expectedGoalId,
              operation,
            },
            this.lifetime.signal,
            dispatch,
          );
          if (this.deferredDispatches.get(agentId) === dispatch) {
            this.deferredDispatches.delete(agentId);
          }
        })
        .catch((err: unknown) => {
          dispatch.fault = err instanceof GoalFaultError ? err.code : 'delivery_unconfirmed';
        });

      const snapshot = await this.finalizeSnapshot(paseo, before);
      return { accepted: true, snapshot };
    });
  }

  private async maybeSendTransitionNotification(
    agent: RefreshedAgent,
    snapshot: GoalViewSnapshot,
  ): Promise<void> {
    if (!this.getConfig().notifyOnGoalBlockedOrDone) return;
    if (typeof this.notifications?.send !== 'function') return;

    const goal = snapshot.goal;
    if (!goal) {
      this.lastNotifiedState.delete(agent.id);
      return;
    }

    const marker = `${goal.id}:${goal.state}`;
    const prevMarker = this.lastNotifiedState.get(agent.id);
    if (prevMarker === marker) return;
    this.lastNotifiedState.set(agent.id, marker);

    const isStoppedAlert =
      goal.state === 'blocked' || goal.state === 'usage_limited' || goal.state === 'budget_limited';
    if (goal.state !== 'complete' && !isStoppedAlert) return;

    const titlePrefix = agent.title ? `${agent.title}` : 'Agent Goal';
    const title =
      goal.state === 'complete'
        ? `Goal complete · ${titlePrefix}`
        : goal.state === 'usage_limited'
          ? `Usage limit reached · ${titlePrefix}`
          : goal.state === 'budget_limited'
            ? `Budget exhausted · ${titlePrefix}`
            : `Goal blocked · ${titlePrefix}`;
    const body = isStoppedAlert
      ? (snapshot.note?.blockerReason ?? goal.nativeReason ?? goal.objective)
      : (snapshot.note?.currentStep ?? goal.objective);

    await this.notifications
      .send({
        title,
        body: body.slice(0, 180),
        key: `agent-goal:${agent.id}:${goal.id}:${goal.state}`,
        open: { type: 'agent', agentId: agent.id },
        data: {
          agentId: agent.id,
          workspaceId: agent.workspaceId ?? '',
          goalId: goal.id,
          state: goal.state,
        },
      })
      .catch(() => {});
  }
}

const toolChecklistEntrySchema = z.object({
  id: z.string().min(1).max(64).optional().describe('Optional stable milestone ID.'),
  title: z.string().trim().min(1).max(280).describe('Short milestone title.'),
  status: checklistStatusSchema.describe('Milestone status.'),
  detail: z.string().trim().max(400).optional().describe('Optional brief note.'),
});

/**
 * Flat single-object tool schema to keep serialized JSON Schema token overhead minimal on every turn,
 * paired with strict per-operation validation inside `execute`.
 */
const agentGoalToolInputSchema = z.object({
  operation: z
    .object({
      type: z
        .enum([
          'read',
          'start',
          'replace',
          'append',
          'progress',
          'pause',
          'resume',
          'complete',
          'block',
          'clear',
          'handoff',
        ])
        .describe('Action to perform on the session Goal.'),
      objective: z
        .string()
        .optional()
        .describe('Required for `start` and `replace`: full objective and acceptance criteria.'),
      addition: z
        .string()
        .optional()
        .describe('Required for `append`: follow-up scope appended to the current objective.'),
      checklistTitles: z
        .array(z.string().trim().min(1).max(280))
        .max(24)
        .optional()
        .describe('Optional for `start`: 3-8 ordered milestone titles.'),
      goalId: z
        .string()
        .optional()
        .describe('Required for `progress`: current `goal.id` from `read` or `start`.'),
      currentStep: z
        .string()
        .optional()
        .describe('Optional for `progress`: concise description of the step now in progress.'),
      checklist: z
        .array(toolChecklistEntrySchema)
        .max(24)
        .optional()
        .describe('Optional for `progress`: full updated milestone checklist.'),
      reason: z
        .string()
        .optional()
        .describe('Required for `block`: concrete reason progress is blocked.'),
      blockerReason: z
        .string()
        .optional()
        .describe('Optional for `progress`: blocker note when reporting a blocked milestone.'),
      requiredUserAction: z
        .string()
        .optional()
        .describe('Optional for `block` or `progress`: exact user action needed to unblock.'),
      summary: z.string().optional().describe('Optional for `complete`: brief completion summary.'),
    })
    .describe('Goal read or mutation payload.'),
});

const strictAgentGoalOperationSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('read') }),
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
  z.object({
    type: z.literal('progress'),
    goalId: z.string().min(1),
    currentStep: z.string().trim().min(1).max(400).optional(),
    blockerReason: z.string().trim().min(1).max(600).optional(),
    requiredUserAction: z.string().trim().min(1).max(600).optional(),
    checklist: z.array(toolChecklistEntrySchema).max(24).optional(),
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
  z.object({ type: z.literal('handoff') }),
]);

export function buildGoalManagerTool(coordinator: GoalCoordinator) {
  return defineAgentTool({
    name: GOAL_TOOL_NAME,
    title: 'Manage Session Goal',
    description:
      'Read or update the Paseo session Goal, milestone checklist, and blocker or completion state. Use `read` to inspect state; `start`, `replace`, or `append` to set or extend an objective; `progress` to update `checklist` milestones and `currentStep`; `block` when waiting on user input; `complete` to finish a tracked (`plugin-managed`) goal; and `pause`, `resume`, `clear`, or `handoff` for lifecycle transitions. Do not call during ordinary tasks without a Goal, and never include secrets.',
    input: agentGoalToolInputSchema,
    async execute({ operation: rawOperation }, { agent, paseo, signal }) {
      const parsedOp = strictAgentGoalOperationSchema.safeParse({
        ...rawOperation,
        ...(rawOperation.type === 'block' && !rawOperation.reason && rawOperation.blockerReason
          ? { reason: rawOperation.blockerReason }
          : {}),
      });
      if (!parsedOp.success) {
        return {
          isError: true,
          text: `Invalid "${rawOperation.type}" arguments: ${parsedOp.error.issues[0]?.message ?? 'schema mismatch'}.`,
        };
      }
      const operation = parsedOp.data;

      const derived = createDerivedSignal([signal, coordinator.signal]);
      const combinedSignal = derived.signal;

      try {
        if (operation.type === 'read') {
          const snapshot = await coordinator.inspectAndPersist(paseo, agent.id, combinedSignal);
          return {
            structuredContent: formatSnapshotForAgent(snapshot),
          };
        }

        if (operation.type === 'progress') {
          const snapshot = await coordinator.reportAgentProgress({
            paseo,
            agentId: agent.id,
            goalId: operation.goalId,
            currentStep: operation.currentStep,
            blockerReason: operation.blockerReason,
            requiredUserAction: operation.requiredUserAction,
            checklist: operation.checklist,
            signal: combinedSignal,
          });
          return {
            structuredContent: formatMutationAckForAgent(snapshot),
          };
        }

        // In Claude Code and Antigravity, native `/goal` mutations on an active/paused/blocked native run
        // replace or interrupt the active chat turn, so dispatch them asynchronously right after acknowledging
        // the tool call. Follow-up updates or clearing an already-complete goal run synchronously in metadata.
        if (agent.provider === 'claude' || agent.provider === 'antigravity') {
          const current = await coordinator.inspectAndPersist(paseo, agent.id, combinedSignal);
          const hasUnfinishedNativeGoal =
            current.goal !== null &&
            current.goal.state !== 'complete' &&
            current.goal.engine ===
              (agent.provider === 'claude' ? 'claude-native' : 'antigravity-native');
          const antigravityMetadataOnly =
            agent.provider === 'antigravity' &&
            (operation.type === 'clear' || operation.type === 'pause') &&
            current.goal?.state !== 'active';

          if (
            hasUnfinishedNativeGoal &&
            !antigravityMetadataOnly &&
            operation.type !== 'block' &&
            operation.type !== 'complete'
          ) {
            const scheduled = await coordinator.scheduleDeferredTurnMutation({
              paseo,
              agentId: agent.id,
              operation,
              signal: combinedSignal,
            });
            return {
              text: 'Native Goal command scheduled; it may replace the remainder of this turn.',
              structuredContent: {
                ok: true,
                delivery: 'scheduled',
                ...(scheduled.snapshot?.goal ? { goalId: scheduled.snapshot.goal.id } : {}),
              },
            };
          }
        }

        const snapshot = await coordinator.applyMutation(
          paseo,
          {
            agentId: agent.id,
            operation,
            source: 'agent',
          },
          combinedSignal,
        );
        const returnCompactAck =
          operation.type === 'complete' ||
          operation.type === 'block' ||
          operation.type === 'pause' ||
          operation.type === 'clear';
        return {
          structuredContent: returnCompactAck
            ? formatMutationAckForAgent(snapshot)
            : formatSnapshotForAgent(snapshot),
        };
      } catch (err) {
        if (err instanceof GoalFaultError) {
          return {
            isError: true,
            text: `Goal operation "${operation.type}" failed: ${err.code}.`,
          };
        }
        throw err;
      } finally {
        derived.dispose();
      }
    },
  });
}

function formatMutationAckForAgent(snapshot: GoalViewSnapshot) {
  if (!snapshot.goal) {
    return { ok: true, goal: null };
  }
  const counts = summarizeChecklist(snapshot.checklist);
  return {
    ok: true,
    goalId: snapshot.goal.id,
    state: snapshot.goal.state,
    engine: snapshot.goal.engine,
    ...(counts.total > 0 ? { progress: `${counts.done}/${counts.total}` } : {}),
  };
}

function formatSnapshotForAgent(snapshot: GoalViewSnapshot) {
  const cleanNote = snapshot.note
    ? {
        ...(snapshot.note.currentStep ? { currentStep: snapshot.note.currentStep } : {}),
        ...(snapshot.note.blockerReason ? { blockerReason: snapshot.note.blockerReason } : {}),
        ...(snapshot.note.requiredUserAction
          ? { requiredUserAction: snapshot.note.requiredUserAction }
          : {}),
      }
    : null;
  const cleanGoal = snapshot.goal
    ? {
        id: snapshot.goal.id,
        state: snapshot.goal.state,
        engine: snapshot.goal.engine,
        objective: snapshot.goal.objective,
        ...(snapshot.goal.interrupted ? { interrupted: true } : {}),
        ...(snapshot.goal.nativeReason ? { nativeReason: snapshot.goal.nativeReason } : {}),
      }
    : null;
  return {
    engine: snapshot.goal?.engine ?? snapshot.preferredEngine,
    goal: cleanGoal,
    ...(snapshot.checklist.length > 0 ? { checklist: snapshot.checklist } : {}),
    ...(cleanNote && Object.keys(cleanNote).length > 0 ? { note: cleanNote } : {}),
    ...(snapshot.goal ? { elapsedSeconds: snapshot.timer.liveSeconds } : {}),
    ...(snapshot.handoff ? { handoff: snapshot.handoff } : {}),
    ...(snapshot.pendingDelivery ? { pendingDelivery: true } : {}),
  };
}

export function buildProviderGoalPromptGuidance(provider: string): string {
  const base = `Call \`${GOAL_TOOL_NAME}\` only when \`/goal\` is active, a Goal exists in this session, or the user asks to track, hand off, or clear a goal; skip it on ordinary tasks. After a completed Goal, leave normal follow-ups untracked, or call \`clear\`, \`append\`, \`replace\`, or \`start\` only when scope changes.`;

  if (provider === 'codex') {
    return `${base} In Codex \`/goal\` runs, use native \`update_goal\` for completion/blockers and \`${GOAL_TOOL_NAME}\` for checklist progress or \`resume\`.`;
  }
  if (provider === 'antigravity') {
    return `${base} If an Antigravity \`/goal\` turn was interrupted by a user message, answer first and call \`resume\` unless asked to stop.`;
  }
  return base;
}
