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
  activityNoteKey,
  applyChecklistToggle,
  buildActivityNotePatch,
  buildChecklistPatch,
  buildHandoffAndSummaryPatch,
  buildSessionScopeKey,
  computeHandoffCandidate,
  createChecklistFromTitles,
  pluginGoalKey,
  readStoredActivityNote,
  readStoredChecklist,
  readStoredHandoff,
  readStoredPluginGoal,
  readStoredTimer,
  reconcileTimerState,
  timersEqual,
  toPluginGoalRecord,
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
  antigravityTurnId?: string;
  claudeClearedObjective?: string;
}

const CONFIRM_BACKOFF_MS = [0, 150, 320, 600, 1050, 1600, 2200] as const;

export class GoalCoordinator {
  private readonly getConfig: () => GoalPluginConfig;
  private readonly notifications?: PluginNotifications;
  private readonly inFlightAgents = new Set<string>();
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
    this.turnStartTimes.clear();
    this.deferredDispatches.clear();
    this.lastNotifiedState.clear();
  }

  recordTurnStarted(agentId: string, nowMs = Date.now()): void {
    this.turnStartTimes.set(agentId, nowMs);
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
      const raw = await this.inspectRaw(paseo, agentId, this.lifetime.signal, false);
      const snapshot = await this.finalizeSnapshot(paseo, raw, {
        intent: { kind: 'observe', turnEnded: true },
        overrideTurnStartedAtMs: recordedStart,
      });

      await this.maybeSendTransitionNotification(raw.agent, snapshot);
      await this.maybeRunPluginAutoContinue(paseo, raw, snapshot);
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
      assertNotAborted(signal);
      return await work();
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
        return {
          agent,
          sessionId,
          scopeKey,
          preferredEngine,
          nativeAvailable,
          goal:
            codexRead.goal ?? (existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null),
          codexNativeSeconds: codexRead.nativeSeconds,
          codexUpdatedAtMs: codexRead.updatedAtMs,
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
        return {
          agent,
          sessionId,
          scopeKey,
          preferredEngine,
          nativeAvailable,
          goal:
            claudeRead.goal ?? (existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null),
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
        return {
          agent,
          sessionId,
          scopeKey,
          preferredEngine,
          nativeAvailable,
          goal: agRead.goal ?? (existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null),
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
        return {
          agent,
          sessionId,
          scopeKey,
          preferredEngine,
          nativeAvailable,
          goal: ocGoal ?? (existingPluginGoal ? toPluginGoalRecord(existingPluginGoal) : null),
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

  private async finalizeSnapshot(
    paseo: PaseoClient,
    raw: RawInspection,
    options: {
      intent?: TimerSyncIntent;
      overrideTurnStartedAtMs?: number | null;
      migratedChecklist?: GoalChecklistItem[];
      migratedNote?: GoalActivityNote | null;
      extraMetadataPatch?: Record<string, unknown>;
    } = {},
  ): Promise<GoalViewSnapshot> {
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
      turnStartedAtMs,
      nowMs,
      intent,
    });

    const checklist =
      options.migratedChecklist ?? readStoredChecklist(agent.metadata, scopeKey, goal?.id ?? null);
    const note =
      options.migratedNote !== undefined
        ? options.migratedNote
        : readStoredActivityNote(agent.metadata, scopeKey, goal?.id ?? null, goal?.state ?? null);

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
      pendingDelivery,
      ...(warningCode ? { warningCode } : {}),
    };

    const metadataPatch: Record<string, unknown> = {
      ...(options.extraMetadataPatch ?? {}),
    };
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
    if (options.migratedChecklist !== undefined) {
      Object.assign(
        metadataPatch,
        buildChecklistPatch(scopeKey, goal?.id ?? null, options.migratedChecklist),
      );
    }
    if (options.migratedNote !== undefined) {
      Object.assign(
        metadataPatch,
        buildActivityNotePatch(scopeKey, goal?.id ?? null, options.migratedNote),
      );
    }

    const handoffAndSummary = buildHandoffAndSummaryPatch({
      snapshot,
      existingMetadata: agent.metadata,
      nowMs,
    });
    Object.assign(metadataPatch, handoffAndSummary);

    if (Object.keys(metadataPatch).length > 0) {
      await paseo.agents
        .ref(agent.id)
        .setMetadata(metadataPatch as Record<string, never>)
        .catch(() => {});
    }

    return snapshot;
  }

  async inspectAndPersist(
    paseo: PaseoClient,
    agentId: string,
    signal: AbortSignal,
  ): Promise<GoalViewSnapshot> {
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
      operation: GoalMutationOperation;
    },
    signal: AbortSignal,
    deferredContext?: DeferredNativeDispatch,
  ): Promise<GoalViewSnapshot> {
    const { agentId, expectedSessionId, expectedGoalId, operation } = input;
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

      // Pure metadata mutations (checklist & auto-continue toggle) work identically across every engine!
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
            throw new GoalFaultError('goal_conflict', 'Maximum 24 checklist items reached.');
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

      if (operation.type === 'toggle_auto_continue') {
        const storedPlugin = readStoredPluginGoal(before.agent.metadata, before.scopeKey);
        if (!storedPlugin) throw new GoalFaultError('no_active_goal');
        const updated: StoredPluginGoal = {
          ...storedPlugin,
          autoContinueEnabled: operation.enabled,
          autoContinueCount: operation.enabled ? 0 : storedPlugin.autoContinueCount,
          stalledAutoTurns: 0,
          updatedAtMs: Date.now(),
        };
        await paseo.agents
          .ref(agentId)
          .setMetadata({ [pluginGoalKey(before.scopeKey)]: updated } as Record<string, never>);
        const refreshed = await this.inspectRaw(paseo, agentId, signal, false);
        return this.finalizeSnapshot(paseo, refreshed);
      }

      // Cross-provider handoff adoption
      if (operation.type === 'handoff') {
        return this.executeHandoff(paseo, before, operation.objectiveOverride, signal);
      }

      // Determine effective target engine for this mutation
      const targetEngine: GoalEngineKind = before.goal?.engine ?? before.preferredEngine;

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
  ): Promise<GoalViewSnapshot> {
    const existing = readStoredPluginGoal(before.agent.metadata, before.scopeKey);
    const nowMs = Date.now();
    let nextGoal: StoredPluginGoal | null = existing;
    let nextChecklist: GoalChecklistItem[] = prevChecklist;
    let nextNote: GoalActivityNote | null = prevNote;
    let timerIntent: TimerSyncIntent = { kind: 'carry' };

    switch (operation.type) {
      case 'start': {
        nextGoal = {
          id: randomUUID(),
          objective: operation.objective,
          state: 'active',
          autoContinueEnabled: operation.autoContinue,
          autoContinueCount: 0,
          stalledAutoTurns: 0,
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
          autoContinueEnabled: existing?.autoContinueEnabled,
          autoContinueCount: 0,
          stalledAutoTurns: 0,
          updatedAtMs: nowMs,
        };
        nextNote = prevNote?.currentStep
          ? { currentStep: prevNote.currentStep, updatedAtMs: nowMs }
          : null;
        timerIntent = existing ? { kind: 'carry' } : { kind: 'reset' };
        break;
      }
      case 'append': {
        if (!existing) throw new GoalFaultError('no_active_goal');
        const combined = `${existing.objective.trimEnd()}\n\n${operation.addition}`;
        if (!goalObjectiveSchema.safeParse(combined).success) {
          throw new GoalFaultError('invalid_objective');
        }
        nextGoal = {
          ...existing,
          objective: combined,
          state: 'active',
          stalledAutoTurns: 0,
          updatedAtMs: nowMs,
        };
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
          autoContinueCount: 0,
          stalledAutoTurns: 0,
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
          ? { currentStep: operation.summary, updatedAtMs: nowMs }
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
    const patch: Record<string, unknown> = {
      [pluginGoalKey(before.scopeKey)]: nextGoal,
      ...buildChecklistPatch(before.scopeKey, nextGoal?.id ?? null, nextChecklist),
      ...buildActivityNotePatch(before.scopeKey, nextGoal?.id ?? null, nextNote),
    };
    await paseo.agents
      .ref(before.agent.id)
      .setMetadata(patch as Record<string, never>)
      .catch(() => {
        throw new GoalFaultError('write_failed');
      });

    const after = await this.inspectRaw(paseo, before.agent.id, signal, false);
    const resolvedIntent: TimerSyncIntent =
      timerIntent.kind === 'carry'
        ? { ...timerIntent, preEditTurnStartMs: editTurnStartMs }
        : timerIntent;
    const snapshot = await this.finalizeSnapshot(paseo, after, {
      intent: resolvedIntent,
      migratedChecklist: nextChecklist,
      migratedNote: nextNote,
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
      if (before.goal) {
        baseInspection = await this.dispatchCodexSlashAndConfirm({
          paseo,
          agentId,
          before,
          slashArg: 'clear',
          expectedCheck: (after) => after.goal === null,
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
          next.goal?.objective === operation.objective && next.goal.state === 'active',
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
      if (before.sessionId) {
        await paseo.agents
          .ref(agentId)
          .setMetadata({ [claudePausedMetadataKey(before.sessionId)]: null } as Record<
            string,
            never
          >)
          .catch(() => {});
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
      await paseo.agents
        .ref(agentId)
        .setMetadata({ [claudePausedMetadataKey(before.sessionId)]: pausedPayload } as Record<
          string,
          never
        >);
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
      await paseo.agents
        .ref(agentId)
        .setMetadata({ [claudePausedMetadataKey(before.sessionId)]: null } as Record<
          string,
          never
        >);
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
      await paseo.agents
        .ref(agentId)
        .setMetadata({ [claudePausedMetadataKey(before.sessionId)]: null } as Record<
          string,
          never
        >);
      const after = wasPaused
        ? await this.inspectRaw(paseo, agentId, signal, false)
        : await sendClaudeSlash(
            'clear',
            (next) => next.goal === null && next.claudeClearedObjective === before.goal?.objective,
            allowInterrupt,
          );
      return this.finalizeSnapshot(paseo, after, {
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

      await handle.setMetadata({
        [antigravityControlMetadataKey(sessionId)]: {
          turnId: before.antigravityTurnId,
          pausedGoal,
        },
      } as Record<string, never>);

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
        autoContinueCount: 0,
        stalledAutoTurns: 0,
        updatedAtMs: nowMs,
      };
      await paseo.agents.ref(before.agent.id).setMetadata({
        [pluginGoalKey(before.scopeKey)]: newPluginGoal,
      } as Record<string, never>);
      const after = await this.inspectRaw(paseo, before.agent.id, signal, false);
      return this.finalizeSnapshot(paseo, after, {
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

      // Reset stall counter on plugin-managed goal whenever meaningful progress is reported
      const storedPlugin = readStoredPluginGoal(before.agent.metadata, before.scopeKey);
      let extraMetadataPatch: Record<string, unknown> | undefined;
      if (storedPlugin && storedPlugin.id === goalId) {
        const progressHash = JSON.stringify({
          step: nextNote.currentStep,
          checklist: nextChecklist,
        });
        if (progressHash !== storedPlugin.lastProgressHash) {
          extraMetadataPatch = {
            [pluginGoalKey(before.scopeKey)]: {
              ...storedPlugin,
              lastProgressHash: progressHash,
              stalledAutoTurns: 0,
              updatedAtMs: nowMs,
            },
          };
        }
      }

      return this.finalizeSnapshot(paseo, before, {
        migratedNote: nextNote,
        ...(nextChecklist ? { migratedChecklist: nextChecklist } : {}),
        ...(extraMetadataPatch ? { extraMetadataPatch } : {}),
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

  private async maybeRunPluginAutoContinue(
    paseo: PaseoClient,
    raw: RawInspection,
    snapshot: GoalViewSnapshot,
  ): Promise<void> {
    const goal = snapshot.goal;
    if (!goal || goal.engine !== 'plugin-managed' || goal.state !== 'active') return;

    const config = this.getConfig();
    const autoEnabled = goal.autoContinueEnabled ?? config.pluginAutoContinue;
    if (!autoEnabled) return;

    const stored = readStoredPluginGoal(raw.agent.metadata, raw.scopeKey);
    if (!stored || stored.state !== 'active') return;

    // Never auto-continue if the agent is waiting on permission or errored.
    if (
      raw.agent.status === 'error' ||
      raw.agent.attentionReason === 'permission' ||
      raw.agent.attentionReason === 'error'
    ) {
      return;
    }

    const maxTurns = Number.parseInt(config.maxAutoContinueTurns, 10) || 8;
    const nextCount = stored.autoContinueCount + 1;
    const nextStalled = stored.stalledAutoTurns + 1;

    if (nextCount > maxTurns || nextStalled > 3) {
      const pausedGoal: StoredPluginGoal = {
        ...stored,
        state: 'paused',
        updatedAtMs: Date.now(),
      };
      await paseo.agents
        .ref(raw.agent.id)
        .setMetadata({ [pluginGoalKey(raw.scopeKey)]: pausedGoal } as Record<string, never>)
        .catch(() => {});
      return;
    }

    const updatedGoal: StoredPluginGoal = {
      ...stored,
      autoContinueCount: nextCount,
      stalledAutoTurns: nextStalled,
      updatedAtMs: Date.now(),
    };
    await paseo.agents
      .ref(raw.agent.id)
      .setMetadata({ [pluginGoalKey(raw.scopeKey)]: updatedGoal } as Record<string, never>)
      .catch(() => {});

    const pendingItems = snapshot.checklist
      .filter((item) => item.status !== 'done' && item.status !== 'skipped')
      .map((item) => `- [${item.status}] ${item.title}`)
      .join('\n');

    const promptLines = [
      `[Agent Goal Auto-Continue (${nextCount}/${maxTurns})]`,
      `Active Goal (ID: ${goal.id}): ${goal.objective}`,
      ...(pendingItems ? [`Remaining checklist:\n${pendingItems}`] : []),
      `Continue working toward the objective. Update progress/checklist with \`${GOAL_TOOL_NAME}\` as you complete milestones. When all acceptance criteria are verified, call \`${GOAL_TOOL_NAME}\` with \`{"operation":{"type":"complete"}}\`. If you need user input or hit an external blocker, call \`${GOAL_TOOL_NAME}\` with \`{"operation":{"type":"block","reason":"..."}}\` instead of guessing.`,
    ];

    await paseo.agents
      .ref(raw.agent.id)
      .send(promptLines.join('\n\n'), { activeTurnBehavior: 'queue' })
      .catch(() => {});
  }
}

const toolChecklistEntrySchema = z.object({
  id: z.string().min(1).max(64).optional(),
  title: z.string().trim().min(1).max(280),
  status: checklistStatusSchema,
  detail: z.string().trim().max(400).optional(),
});

const agentGoalToolInputSchema = z.object({
  operation: z.discriminatedUnion('type', [
    z.object({
      type: z.literal('read'),
    }),
    z.object({
      type: z.literal('start'),
      objective: goalObjectiveSchema.describe(
        'Concise goal objective and acceptance criteria. Resets the elapsed timer.',
      ),
      checklistTitles: z
        .array(z.string().trim().min(1).max(280))
        .max(24)
        .optional()
        .describe('Optional ordered milestone checklist items for visual GUI progress tracking.'),
    }),
    z.object({
      type: z.literal('replace'),
      objective: goalObjectiveSchema.describe(
        'Revised full objective brief, keeping elapsed timer and existing checklist.',
      ),
    }),
    z.object({
      type: z.literal('append'),
      addition: z
        .string()
        .trim()
        .min(1)
        .max(2000)
        .describe('Small independent addition appended to the current objective.'),
    }),
    z.object({
      type: z.literal('progress'),
      goalId: z.string().min(1).describe('Current goal.id returned by read or start.'),
      currentStep: z
        .string()
        .trim()
        .min(1)
        .max(400)
        .optional()
        .describe('One-sentence description of the task currently in progress.'),
      blockerReason: z
        .string()
        .trim()
        .min(1)
        .max(600)
        .optional()
        .describe('Concrete reason blocking progress when the goal is blocked.'),
      requiredUserAction: z
        .string()
        .trim()
        .min(1)
        .max(600)
        .optional()
        .describe('Exact user action required to unblock progress, if applicable.'),
      checklist: z
        .array(toolChecklistEntrySchema)
        .max(24)
        .optional()
        .describe('Full updated milestone checklist shown in the Paseo Goal GUI.'),
    }),
    z.object({
      type: z.literal('pause'),
    }),
    z.object({
      type: z.literal('resume'),
    }),
    z.object({
      type: z.literal('complete'),
      summary: z
        .string()
        .trim()
        .max(400)
        .optional()
        .describe('Short completion summary (used for plugin-managed goals).'),
    }),
    z.object({
      type: z.literal('block'),
      reason: z.string().trim().min(1).max(600),
      requiredUserAction: z.string().trim().min(1).max(600).optional(),
    }),
    z.object({
      type: z.literal('clear'),
    }),
    z.object({
      type: z.literal('handoff'),
    }),
  ]),
});

export function buildGoalManagerTool(coordinator: GoalCoordinator) {
  return defineAgentTool({
    name: GOAL_TOOL_NAME,
    title: 'Goal Manager',
    description:
      'Inspect and manage the current Paseo Agent Goal, structured milestone checklist, live task status note, and cross-provider goal handoff. Call `read` first when starting multi-step work or checking for an existing goal. Report milestone transitions and current task updates via `progress` so the Paseo Goal GUI stays accurate in real time.',
    input: agentGoalToolInputSchema,
    async execute({ operation }, { agent, paseo, signal }) {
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
            structuredContent: formatSnapshotForAgent(snapshot),
          };
        }

        // In Claude Code and Antigravity, native `/goal` mutations replace or interrupt the active chat turn,
        // so dispatch them asynchronously right after acknowledging the tool call when running natively.
        if (agent.provider === 'claude' || agent.provider === 'antigravity') {
          const current = await coordinator.inspectAndPersist(paseo, agent.id, combinedSignal);
          const usesNativeTurnCommand =
            (current.goal?.engine ?? current.preferredEngine) ===
            (agent.provider === 'claude' ? 'claude-native' : 'antigravity-native');

          if (
            usesNativeTurnCommand &&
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
              text: 'Native Goal command scheduled for immediate delivery. It may replace the remainder of this turn. Read again or check the Paseo Goal GUI to confirm.',
              structuredContent: {
                delivery: 'scheduled',
                ...(scheduled.snapshot ? formatSnapshotForAgent(scheduled.snapshot) : {}),
              },
            };
          }
        }

        const snapshot = await coordinator.applyMutation(
          paseo,
          {
            agentId: agent.id,
            operation,
          },
          combinedSignal,
        );
        return {
          structuredContent: formatSnapshotForAgent(snapshot),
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

function formatSnapshotForAgent(snapshot: GoalViewSnapshot) {
  return {
    provider: snapshot.provider,
    engine: snapshot.goal?.engine ?? snapshot.preferredEngine,
    nativeAvailable: snapshot.nativeAvailable,
    goal: snapshot.goal,
    checklist: snapshot.checklist,
    note: snapshot.note,
    elapsedSeconds: snapshot.timer.liveSeconds,
    ...(snapshot.handoff ? { handoff: snapshot.handoff } : {}),
    ...(snapshot.pendingDelivery ? { pendingDelivery: true } : {}),
  };
}

export function buildProviderGoalPromptGuidance(provider: string): string {
  const sharedGuidance = [
    `Use the \`${GOAL_TOOL_NAME}\` tool to inspect and track multi-step objectives, milestone checklists, and live task status in Paseo's Goal GUI.`,
    `Before starting complex multi-step work, call \`${GOAL_TOOL_NAME}\` with \`{"operation":{"type":"read"}}\` to check for an active Goal or a cross-provider handoff.`,
    `When tracking a Goal, provide 3-8 clear milestone items in \`checklistTitles\` (or update \`checklist\` and \`currentStep\` via \`progress\`) as you advance through milestones so the user sees live visual progress.`,
    'Wait for explicit user confirmation before adopting a cross-provider `handoff`, pausing, or clearing a Goal. Do not include secrets in objectives or progress notes.',
  ];

  if (provider === 'codex') {
    sharedGuidance.push(
      `Prefer \`${GOAL_TOOL_NAME}\` over built-in get_goal/create_goal for Goal reads, creation, edits, pauses, resumptions, and checklist progress. Use Codex's native update_goal only to mark native completion or native blocker status. When a user reply resolves a blocker on a blocked Goal, call \`resume\` via \`${GOAL_TOOL_NAME}\` before continuing.`,
    );
  } else if (provider === 'claude') {
    sharedGuidance.push(
      `In Claude Code, native Goal starts/replacements/pauses/resumptions dispatched via \`${GOAL_TOOL_NAME}\` may replace the remainder of the current turn; once the new Goal ID is active, report \`progress\` with that ID.`,
    );
  } else if (provider === 'antigravity') {
    sharedGuidance.push(
      `In Antigravity, if \`read\` shows a paused Goal with \`interrupted: true\` (stopped early when a user message interrupted the /goal turn), answer the user's message first and then call \`resume\` unless the user asked to stop or pause.`,
    );
  } else {
    sharedGuidance.push(
      `When using Paseo's plugin-managed Goal engine, call \`complete\` once all acceptance criteria are verified, or \`block\` with a concrete \`reason\` and \`requiredUserAction\` if blocked on user input.`,
    );
  }

  return sharedGuidance.join(' ');
}
