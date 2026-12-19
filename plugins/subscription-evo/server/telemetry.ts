import { randomUUID } from 'node:crypto';
import type { UsageReportEntry } from '@getpaseo/protocol/messages';
import {
  appendUsageEvent,
  buildQuotaCards,
  buildUsageDashboard,
  buildUsageSummary,
  hasSettleableCalibrations,
  recordQuotaSnapshots,
  settleDeferredCalibrations,
  type IncomingQuotaWindow,
  type InFlightTurnScope,
} from '../shared/calibration';
import {
  estimateUsageCost,
  maxPlausibleTurnCostUsd,
  normalizeModelName,
  normalizeProviderName,
  normalizeUsageTokens,
  roundUsd,
  type ModelPriceRule,
} from '../shared/pricing';
import {
  freshTelemetryState,
  type AgentBaselineRecord,
  type TelemetryState,
  type UsageDashboardOutput,
  type UsagePeriod,
  type UsageSummaryOutput,
} from '../shared/usage-model';
import { quotaReadingTime, remainingCapacity } from '../shared/policy';
import type { Agent, Bridge } from './bridge';
import type { TelemetryStore } from './telemetry-store';

const QUOTA_POLL_INTERVAL_MS = 5 * 60_000; // Matches Paseo daemon's 5-min built-in cache TTL
const TURN_AFTER_QUOTA_THROTTLE_MS = 2 * 60_000;
const STEP_BASED_PROVIDERS = new Set(['codex', 'openai']);

interface RawUsageSignature {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
  hasReportedCost: boolean;
}

interface AgentUsageTracker {
  provider: string;
  model: string;
  sessionId: string | null;
  usageScopeKey: string | null;
  reportId: string | null;
  lastTurnId: string | null;
  countedTurnId: string | null;
  lastRaw: RawUsageSignature;
  lastNormalized: {
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
  };
  lastReportedCostUsd: number;
  costBaselineUnknown: boolean;
}

export type ObservedAgentInput = Pick<
  Agent,
  'id' | 'provider' | 'model' | 'lastUsage' | 'activeTurn' | 'internal'
> &
  Partial<Pick<Agent, 'runtimeInfo' | 'persistence' | 'usageScopeKey' | 'status'>>;

function readRawSignature(usage: Agent['lastUsage']): RawUsageSignature | null {
  if (!usage) return null;
  const inputTokens = finiteNonNeg(usage.inputTokens);
  const cachedInputTokens = finiteNonNeg(usage.cachedInputTokens);
  const outputTokens = finiteNonNeg(usage.outputTokens);
  const hasReportedCost =
    typeof usage.totalCostUsd === 'number' &&
    Number.isFinite(usage.totalCostUsd) &&
    usage.totalCostUsd > 0;
  const totalCostUsd = hasReportedCost ? usage.totalCostUsd! : 0;
  if (inputTokens === 0 && cachedInputTokens === 0 && outputTokens === 0 && !hasReportedCost) {
    return null;
  }
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalCostUsd,
    hasReportedCost,
  };
}

function sameRawTokens(a: RawUsageSignature, b: RawUsageSignature): boolean {
  return (
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.outputTokens === b.outputTokens
  );
}

function sameRawSignature(a: RawUsageSignature, b: RawUsageSignature): boolean {
  return (
    sameRawTokens(a, b) &&
    a.hasReportedCost === b.hasReportedCost &&
    Math.abs(a.totalCostUsd - b.totalCostUsd) < 1e-9
  );
}

function finiteNonNeg(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function extractSessionId(agent: ObservedAgentInput): string | null {
  return agent.persistence?.sessionId ?? agent.runtimeInfo?.sessionId ?? null;
}

function toBaselineRecord(tracker: AgentUsageTracker, ts: number): AgentBaselineRecord {
  return {
    provider: tracker.provider,
    model: tracker.model,
    sessionId: tracker.sessionId,
    reportId: tracker.reportId,
    lastTurnId: tracker.lastTurnId,
    countedTurnId: tracker.countedTurnId,
    lastRaw: {
      inputTokens: tracker.lastRaw.inputTokens,
      cachedInputTokens: tracker.lastRaw.cachedInputTokens,
      outputTokens: tracker.lastRaw.outputTokens,
      totalCostUsd: tracker.lastRaw.totalCostUsd,
      hasReportedCost: tracker.lastRaw.hasReportedCost,
    },
    lastReportedCostUsd: tracker.lastReportedCostUsd,
    ...(tracker.costBaselineUnknown ? { costBaselineUnknown: true } : {}),
    updatedAt: ts,
  };
}

export function extractQuotaWindows(entries: readonly UsageReportEntry[]): IncomingQuotaWindow[] {
  const out: IncomingQuotaWindow[] = [];
  for (const entry of entries) {
    if (entry.report.status !== 'available') continue;
    const fetchedAt = quotaReadingTime(entry.fetchedAt, entry.report.observedAt);
    if (!Number.isFinite(fetchedAt) || fetchedAt < 0 || !entry.id || !entry.sourceLabel) continue;
    for (const w of entry.report.windows) {
      const remainingPct = remainingCapacity(w);
      if (remainingPct === null || !w.id || !w.label) continue;
      const usedPct = w.usedPct ?? 100 - remainingPct;
      out.push({
        reportId: entry.id,
        sourceId: entry.sourceId,
        sourceLabel: entry.sourceLabel,
        accountLabel: entry.account?.label ?? null,
        planLabel: entry.report.planLabel ?? null,
        fetchedAt,
        windowId: w.id,
        windowLabel: w.label,
        shortLabel: w.shortLabel ?? null,
        durationSeconds:
          typeof w.durationSeconds === 'number' && w.durationSeconds > 0 ? w.durationSeconds : null,
        usedPct,
        remainingPct,
        resetsAt: w.resetsAt ?? null,
      });
    }
  }
  return out;
}

/**
 * Pure Paseo-side token usage & Mode A quota auto-calibration collector.
 *
 * - Never scans external CLI files on disk.
 * - Never triggers `forceRefresh: true` upstream quota calls (only reads Paseo's 5-min cache
 *   and piggybacks on reports already fetched by UsageMonitor).
 */
export class TelemetryCollector {
  private trackers = new Map<string, AgentUsageTracker>();
  private liveSeeded = new Set<string>();
  private turnStartTimes = new Map<string, number>();
  private stopObserver: (() => void) | null = null;
  private quotaTimer: ReturnType<typeof setInterval> | null = null;
  private initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  private lastQuotaPollAt = 0;
  private quotaPollInFlight: Promise<void> | null = null;
  private stopped = false;

  constructor(
    readonly store: TelemetryStore,
    private readonly bridge: Pick<Bridge, 'snapshot' | 'cachedUsageList' | 'observeAgents'>,
    private readonly now: () => number = Date.now,
    private readonly makeId: () => string = randomUUID,
  ) {}

  start(): void {
    if (this.stopped) return;
    if (typeof this.bridge.observeAgents === 'function' && !this.stopObserver) {
      this.stopObserver = this.bridge.observeAgents({
        onSnapshot: (agents) => {
          for (const agent of agents) {
            // Seed existing agents on connect/reconnect without fabricating usage spikes.
            this.observeAgent(agent, { seedOnly: !this.liveSeeded.has(agent.id) });
          }
          // Now that live in-flight turns are known across all active agents, settle any
          // previously deferred or migrated quota snapshots whose blocking turns have finished.
          this.settleInFlightCalibrations();
        },
        onUpsert: (agent) => {
          this.observeAgent(agent, { seedOnly: false });
        },
        onRemove: (agentId) => {
          this.trackers.delete(agentId);
          this.liveSeeded.delete(agentId);
          if (this.turnStartTimes.delete(agentId)) {
            this.settleInFlightCalibrations();
          }
        },
      });
    }

    if (typeof this.bridge.cachedUsageList === 'function' && !this.quotaTimer) {
      this.initialQuotaTimer = setTimeout(() => {
        this.initialQuotaTimer = null;
        void this.pollCachedQuota();
      }, 4000);
      this.initialQuotaTimer.unref?.();

      this.quotaTimer = setInterval(() => {
        void this.pollCachedQuota();
      }, QUOTA_POLL_INTERVAL_MS);
      this.quotaTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopObserver?.();
    this.stopObserver = null;
    if (this.initialQuotaTimer) {
      clearTimeout(this.initialQuotaTimer);
      this.initialQuotaTimer = null;
    }
    if (this.quotaTimer) {
      clearInterval(this.quotaTimer);
      this.quotaTimer = null;
    }
    await this.store.close();
  }

  private hydrateTracker(agentId: string): AgentUsageTracker | undefined {
    const inMem = this.trackers.get(agentId);
    if (inMem) return inMem;
    const saved = this.store.state.agentBaselines?.[agentId];
    if (!saved) return undefined;
    const raw: RawUsageSignature = {
      inputTokens: saved.lastRaw.inputTokens,
      cachedInputTokens: saved.lastRaw.cachedInputTokens,
      outputTokens: saved.lastRaw.outputTokens,
      totalCostUsd: saved.lastRaw.totalCostUsd,
      hasReportedCost: Boolean(saved.lastRaw.hasReportedCost || saved.lastRaw.totalCostUsd > 0),
    };
    const norm = normalizeUsageTokens(saved.provider, raw);
    const hydrated: AgentUsageTracker = {
      provider: saved.provider,
      model: saved.model,
      sessionId: saved.sessionId ?? null,
      usageScopeKey: null,
      reportId: saved.reportId ?? null,
      lastTurnId: saved.lastTurnId ?? null,
      countedTurnId: saved.countedTurnId ?? null,
      lastRaw: raw,
      lastNormalized: {
        uncachedInputTokens: norm.uncachedInputTokens,
        cachedInputTokens: norm.cachedInputTokens,
        outputTokens: norm.outputTokens,
      },
      lastReportedCostUsd: saved.lastReportedCostUsd,
      costBaselineUnknown: Boolean(saved.costBaselineUnknown),
    };
    this.trackers.set(agentId, hydrated);
    return hydrated;
  }

  private currentInFlightScopes(): InFlightTurnScope[] {
    const out: InFlightTurnScope[] = [];
    for (const [agentId, sinceTs] of this.turnStartTimes.entries()) {
      const tracker = this.hydrateTracker(agentId);
      if (!tracker || STEP_BASED_PROVIDERS.has(tracker.provider)) continue;
      out.push({
        provider: tracker.provider,
        model: tracker.model,
        reportId: tracker.reportId,
        sinceTs,
      });
    }
    return out;
  }

  private settleInFlightCalibrations(): void {
    if (this.stopped) return;
    const inFlight = this.currentInFlightScopes();
    if (!hasSettleableCalibrations(this.store.state, { inFlight })) return;
    const now = this.now();
    this.store.mutate((state) => {
      settleDeferredCalibrations(state, now, this.makeId, { inFlight });
    });
  }

  /**
   * Called from `agent.close.after` / `agent.archive.after` hooks so a closed or archived
   * agent never leaves a stale in-flight turn blocking quota calibration settlement.
   */
  onAgentInactive(agentId: string): void {
    if (this.stopped) return;
    if (this.turnStartTimes.delete(agentId)) {
      this.settleInFlightCalibrations();
    }
  }

  /**
   * Called from `agent.turn.before` hook so untracked agents have a baseline before new output.
   */
  async onTurnBefore(agentId: string): Promise<void> {
    if (this.stopped) return;
    if (!this.turnStartTimes.has(agentId)) {
      this.turnStartTimes.set(agentId, this.now());
    }
    if (this.liveSeeded.has(agentId) || this.trackers.has(agentId)) return;
    try {
      const snap = await this.bridge.snapshot(agentId);
      if (!this.liveSeeded.has(agentId) && !this.trackers.has(agentId)) {
        this.observeAgent(snap, { seedOnly: true });
      }
    } catch {
      // Ignore transient host errors.
    }
  }

  /**
   * Called from `agent.turn.after` hook to ensure final turn usage is captured even if
   * live observer missed an update, and gently checks Paseo's cached quota for Mode A calibration.
   */
  async onTurnAfter(agentId: string, turnId?: string | null): Promise<void> {
    if (this.stopped) return;
    try {
      const before = this.hydrateTracker(agentId)?.lastRaw;
      const snap = await this.bridge.snapshot(agentId);
      // A live update can arrive while the final read is in flight. Never
      // overwrite that newer baseline or attribute a later turn to this hook.
      if (
        before === this.hydrateTracker(agentId)?.lastRaw &&
        (!turnId || !snap.activeTurn || turnId === snap.activeTurn.turnId)
      ) {
        this.observeAgent(snap, { seedOnly: false, turnId: turnId ?? null, turnEnded: true });
      }
    } catch {
      // Ignore transient host errors.
    }
    if (this.turnStartTimes.delete(agentId)) {
      this.settleInFlightCalibrations();
    }
    if (this.now() - this.lastQuotaPollAt >= TURN_AFTER_QUOTA_THROTTLE_MS) {
      void this.pollCachedQuota();
    }
  }

  /**
   * Piggyback ingestion of Paseo UsageReportEntry[] already fetched elsewhere (zero extra requests).
   */
  ingestUsageReports(entries: readonly UsageReportEntry[], agentId?: string): number {
    if (this.stopped || !entries.length) return 0;
    if (agentId && entries.length === 1 && entries[0]?.id) {
      const reportId = entries[0].id;
      const tracker = this.hydrateTracker(agentId);
      if (tracker && tracker.reportId !== reportId) {
        tracker.reportId = reportId;
        this.store.mutate((state) => {
          const baselines = (state.agentBaselines ??= {});
          baselines[agentId] = toBaselineRecord(tracker, this.now());
        });
      }
    }
    const windows = extractQuotaWindows(entries);
    if (!windows.length) return 0;
    const inFlight = this.currentInFlightScopes();
    return this.store.mutate((state) =>
      recordQuotaSnapshots(state, windows, this.now(), this.makeId, { inFlight }),
    );
  }

  async pollCachedQuota(): Promise<void> {
    if (this.stopped || typeof this.bridge.cachedUsageList !== 'function') return;
    if (this.quotaPollInFlight) return this.quotaPollInFlight;
    this.lastQuotaPollAt = this.now();
    this.quotaPollInFlight = (async () => {
      try {
        const entries = await this.bridge.cachedUsageList!();
        await this.resolveMultiAccountAgentBindings(entries);
        this.ingestUsageReports(entries);
      } catch {
        // Never fail or spam retries on cached quota read failure.
      } finally {
        this.quotaPollInFlight = null;
      }
    })();
    return this.quotaPollInFlight;
  }

  /**
   * Gently syncs Paseo's in-memory quota cache (`forceRefresh: false`, zero upstream requests)
   * when opening or refreshing the usage dashboard so manual quota refreshes appear immediately.
   */
  async syncCachedQuota(minIntervalMs = 5_000, timeoutMs = 2_000): Promise<void> {
    if (this.stopped || typeof this.bridge.cachedUsageList !== 'function') return;
    if (this.now() - this.lastQuotaPollAt < minIntervalMs && !this.quotaPollInFlight) {
      this.settleInFlightCalibrations();
      return;
    }
    const task = (async () => {
      if (this.quotaPollInFlight) {
        await this.quotaPollInFlight;
        if (this.stopped) return;
        if (this.now() - this.lastQuotaPollAt < minIntervalMs) return;
      }
      await this.pollCachedQuota();
    })();
    if (timeoutMs <= 0) {
      await task;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        task,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * When multiple subscription accounts exist for the same provider, resolves each active agent's
   * account `reportId` from Paseo's already-warmed usage cache (`forceRefresh: false`).
   */
  private async resolveMultiAccountAgentBindings(
    entries: readonly UsageReportEntry[],
  ): Promise<void> {
    if (this.stopped || typeof this.bridge.cachedUsageList !== 'function') return;
    const reportsPerSource = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (!entry.id || !entry.sourceId) continue;
      const src = normalizeProviderName(entry.sourceId);
      let set = reportsPerSource.get(src);
      if (!set) {
        set = new Set<string>();
        reportsPerSource.set(src, set);
      }
      set.add(entry.id);
    }
    const multiAccountSources = new Set<string>();
    for (const [src, ids] of reportsPerSource.entries()) {
      if (ids.size > 1) multiAccountSources.add(src);
    }
    if (!multiAccountSources.size) return;

    for (const [agentId, tracker] of this.trackers.entries()) {
      if (this.stopped) return;
      if (tracker.reportId || !multiAccountSources.has(tracker.provider)) continue;
      try {
        const agentEntries = await this.bridge.cachedUsageList(agentId);
        if (agentEntries.length === 1 && agentEntries[0]?.id) {
          tracker.reportId = agentEntries[0].id;
        }
      } catch {
        // Ignore per-agent cache resolution errors.
      }
    }
  }

  /**
   * Core pure-Paseo token delta/step extractor.
   *
   * - Codex / OpenAI: `lastUsage` represents each individual model step (`last_token_usage`),
   *   so every distinct non-zero step change is recorded directly (`mode: 'step'`).
   * - Claude / Antigravity / ACP / others:
   *   - Token counters (`inputTokens`, `cachedInputTokens`, `outputTokens`) are per-turn
   *     (with intra-turn monotonic support when multiple updates share the same non-ACP `turnId`).
   *   - `totalCostUsd` (when reported by Claude or ACP `usage_update`) is session-cumulative across turns,
   *     so we track `lastReportedCostUsd` independently and persist it across reloads and idle session closes.
   */
  observeAgent(
    agent: ObservedAgentInput,
    options: { seedOnly?: boolean; turnId?: string | null; turnEnded?: boolean } = {},
  ): boolean {
    if (this.stopped || agent.internal) return false;
    this.liveSeeded.add(agent.id);

    const raw = readRawSignature(agent.lastUsage);
    const provider = normalizeProviderName(agent.provider);
    const model = normalizeModelName(agent.runtimeInfo?.model ?? agent.model, agent.provider);
    const sessionId = extractSessionId(agent);
    const usageScopeKey = agent.usageScopeKey ?? null;
    const turnId = options.turnId ?? agent.activeTurn?.turnId ?? null;
    const isStepProvider = STEP_BASED_PROVIDERS.has(provider);

    // Track turn start times for non-step providers so long turns match mid-turn quota ticks
    if (!isStepProvider) {
      if (agent.activeTurn && !options.turnEnded) {
        const parsedStart = agent.activeTurn.startedAt
          ? Date.parse(agent.activeTurn.startedAt)
          : NaN;
        if (Number.isFinite(parsedStart) && parsedStart > 0) {
          const prevStart = this.turnStartTimes.get(agent.id);
          this.turnStartTimes.set(
            agent.id,
            prevStart !== undefined ? Math.min(prevStart, parsedStart) : parsedStart,
          );
        } else if (!this.turnStartTimes.has(agent.id)) {
          this.turnStartTimes.set(agent.id, this.now());
        }
      }
    }

    const existing = this.hydrateTracker(agent.id);
    if (
      existing &&
      usageScopeKey &&
      existing.usageScopeKey &&
      existing.usageScopeKey !== usageScopeKey
    ) {
      existing.reportId = null;
    }

    if (!raw) {
      if (
        options.turnEnded ||
        (!agent.activeTurn &&
          agent.status &&
          agent.status !== 'running' &&
          agent.status !== 'initializing')
      ) {
        if (this.turnStartTimes.delete(agent.id) && !options.seedOnly) {
          this.settleInFlightCalibrations();
        }
      }
      if (!existing) {
        // If seeded on startup with an existing persisted session ID but unloaded `lastUsage`,
        // remember that pre-existing cumulative session cost is unknown until the first resumed turn.
        const costBaselineUnknown = Boolean(options.seedOnly && sessionId && !isStepProvider);
        const seeded: AgentUsageTracker = {
          provider,
          model,
          sessionId,
          usageScopeKey,
          reportId: null,
          lastTurnId: turnId,
          countedTurnId: null,
          lastRaw: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0,
            hasReportedCost: false,
          },
          lastNormalized: {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
          },
          lastReportedCostUsd: 0,
          costBaselineUnknown,
        };
        this.trackers.set(agent.id, seeded);
      } else {
        const sessionChanged = Boolean(
          existing.sessionId && sessionId && existing.sessionId !== sessionId,
        );
        if (existing.provider !== provider || sessionChanged) {
          existing.lastReportedCostUsd = 0;
          existing.costBaselineUnknown = Boolean(options.seedOnly && sessionId && !isStepProvider);
          existing.reportId = existing.provider !== provider ? null : existing.reportId;
        }
        existing.provider = provider;
        existing.model = model;
        existing.sessionId = sessionId ?? existing.sessionId;
        existing.usageScopeKey = usageScopeKey ?? existing.usageScopeKey;
      }
      return false;
    }

    const norm = normalizeUsageTokens(provider, raw);

    if (options.seedOnly) {
      if (
        !isStepProvider &&
        !agent.activeTurn &&
        agent.status &&
        agent.status !== 'running' &&
        agent.status !== 'initializing'
      ) {
        this.turnStartTimes.delete(agent.id);
      }
      const sessionChanged = Boolean(
        existing?.sessionId && sessionId && existing.sessionId !== sessionId,
      );
      const preservedCost = raw.hasReportedCost
        ? raw.totalCostUsd
        : existing && existing.provider === provider && !sessionChanged
          ? existing.lastReportedCostUsd
          : 0;
      const tracker: AgentUsageTracker = {
        provider,
        model,
        sessionId: sessionId ?? existing?.sessionId ?? null,
        usageScopeKey: usageScopeKey ?? existing?.usageScopeKey ?? null,
        reportId: existing && existing.provider === provider ? existing.reportId : null,
        lastTurnId: turnId,
        countedTurnId: turnId,
        lastRaw: raw,
        lastNormalized: {
          uncachedInputTokens: norm.uncachedInputTokens,
          cachedInputTokens: norm.cachedInputTokens,
          outputTokens: norm.outputTokens,
        },
        lastReportedCostUsd: preservedCost,
        costBaselineUnknown: false,
      };
      this.trackers.set(agent.id, tracker);
      this.persistBaselineOnly(agent.id, tracker);
      return false;
    }

    const nowTs = this.now();
    const observedTurnStart = this.turnStartTimes.get(agent.id);
    const turnFinished =
      Boolean(options.turnEnded) ||
      (!agent.activeTurn && (!agent.status || agent.status !== 'running'));

    if (!existing) {
      const tracker: AgentUsageTracker = {
        provider,
        model,
        sessionId,
        usageScopeKey,
        reportId: null,
        lastTurnId: turnId,
        countedTurnId: turnId,
        lastRaw: raw,
        lastNormalized: {
          uncachedInputTokens: norm.uncachedInputTokens,
          cachedInputTokens: norm.cachedInputTokens,
          outputTokens: norm.outputTokens,
        },
        lastReportedCostUsd: raw.hasReportedCost ? raw.totalCostUsd : 0,
        costBaselineUnknown: false,
      };
      this.trackers.set(agent.id, tracker);
      const startedAt =
        !isStepProvider && observedTurnStart !== undefined && observedTurnStart <= nowTs
          ? observedTurnStart
          : nowTs;
      if (!isStepProvider) {
        if (turnFinished) this.turnStartTimes.delete(agent.id);
        else this.turnStartTimes.set(agent.id, nowTs);
      }
      return this.recordNormalizedDelta({
        ts: nowTs,
        startedAt,
        agentId: agent.id,
        reportId: tracker.reportId,
        provider,
        model,
        turnId,
        uncachedInputTokens: norm.uncachedInputTokens,
        cachedInputTokens: norm.cachedInputTokens,
        outputTokens: norm.outputTokens,
        reportedCostUsd: raw.hasReportedCost ? raw.totalCostUsd : undefined,
        hasReportedCost: raw.hasReportedCost,
        mode: isStepProvider ? 'step' : 'delta',
        isNewTurn: true,
        tracker,
        settleDeferred: !isStepProvider && turnFinished,
      });
    }

    // Exact duplicate snapshot (e.g. agent_update followed by agent.turn.after fetch) -> ignore!
    if (
      sameRawSignature(existing.lastRaw, raw) &&
      existing.provider === provider &&
      existing.model === model
    ) {
      if (!isStepProvider && turnFinished && this.turnStartTimes.delete(agent.id)) {
        this.settleInFlightCalibrations();
      }
      return false;
    }

    const providerOrModelChanged = existing.provider !== provider || existing.model !== model;
    const sessionChanged = Boolean(
      existing.sessionId && sessionId && existing.sessionId !== sessionId,
    );
    const isNewTurn =
      turnId !== null
        ? existing.countedTurnId !== turnId
        : providerOrModelChanged || !isStepProvider;

    let deltaUncached = 0;
    let deltaCached = 0;
    let deltaOutput = 0;
    let deltaReportedCost: number | undefined;
    let effectiveHasReportedCost = false;

    const tokensUnchanged =
      sameRawTokens(existing.lastRaw, raw) && !providerOrModelChanged && !sessionChanged;

    if (isStepProvider) {
      if (!tokensUnchanged) {
        deltaUncached = norm.uncachedInputTokens;
        deltaCached = norm.cachedInputTokens;
        deltaOutput = norm.outputTokens;
      }
      if (raw.hasReportedCost) {
        deltaReportedCost = raw.totalCostUsd;
        effectiveHasReportedCost = true;
      }
    } else {
      if (!tokensUnchanged) {
        const prev = existing.lastNormalized;
        const sameActiveNonAcpTurn =
          turnId !== null &&
          existing.lastTurnId !== null &&
          turnId === existing.lastTurnId &&
          !turnId.startsWith('acp:');
        const isIntraTurnMonotonic =
          sameActiveNonAcpTurn &&
          !providerOrModelChanged &&
          !sessionChanged &&
          norm.uncachedInputTokens >= prev.uncachedInputTokens &&
          norm.cachedInputTokens >= prev.cachedInputTokens &&
          norm.outputTokens >= prev.outputTokens;

        if (isIntraTurnMonotonic) {
          deltaUncached = norm.uncachedInputTokens - prev.uncachedInputTokens;
          deltaCached = norm.cachedInputTokens - prev.cachedInputTokens;
          deltaOutput = norm.outputTokens - prev.outputTokens;
        } else {
          deltaUncached = norm.uncachedInputTokens;
          deltaCached = norm.cachedInputTokens;
          deltaOutput = norm.outputTokens;
        }
      }

      if (raw.hasReportedCost) {
        if (existing.costBaselineUnknown) {
          // Unloaded pre-existing session resumed for the first time: `raw.totalCostUsd` includes
          // all historical turns of that session. Guard against dumping historical cost into one turn.
          const maxSingleTurn = maxPlausibleTurnCostUsd(
            {
              provider,
              model,
              uncachedInputTokens: deltaUncached,
              cachedInputTokens: deltaCached,
              outputTokens: deltaOutput,
            },
            this.store.state.pricingOverrides,
          );
          if (maxSingleTurn !== null && raw.totalCostUsd > maxSingleTurn) {
            deltaReportedCost = undefined;
            effectiveHasReportedCost = false;
          } else {
            deltaReportedCost = raw.totalCostUsd;
            effectiveHasReportedCost = true;
          }
        } else if (
          !sessionChanged &&
          existing.provider === provider &&
          raw.totalCostUsd + 1e-9 >= existing.lastReportedCostUsd
        ) {
          deltaReportedCost = Math.max(0, raw.totalCostUsd - existing.lastReportedCostUsd);
          effectiveHasReportedCost = true;
        } else {
          deltaReportedCost = raw.totalCostUsd;
          effectiveHasReportedCost = true;
        }
      }
    }

    if (existing.provider !== provider) {
      existing.reportId = null;
    }
    existing.provider = provider;
    existing.model = model;
    existing.sessionId = sessionId ?? (sessionChanged ? null : existing.sessionId);
    existing.usageScopeKey = usageScopeKey ?? existing.usageScopeKey;
    existing.lastTurnId = turnId;
    if (turnId !== null && (deltaUncached > 0 || deltaCached > 0 || deltaOutput > 0)) {
      existing.countedTurnId = turnId;
    }
    existing.lastRaw = raw;
    existing.lastNormalized = {
      uncachedInputTokens: norm.uncachedInputTokens,
      cachedInputTokens: norm.cachedInputTokens,
      outputTokens: norm.outputTokens,
    };
    if (raw.hasReportedCost) {
      existing.lastReportedCostUsd = raw.totalCostUsd;
      existing.costBaselineUnknown = false;
    } else if (sessionChanged || providerOrModelChanged) {
      existing.lastReportedCostUsd = 0;
      existing.costBaselineUnknown = false;
    }

    const startedAt =
      !isStepProvider && observedTurnStart !== undefined && observedTurnStart <= nowTs
        ? observedTurnStart
        : nowTs;
    if (!isStepProvider) {
      if (turnFinished) this.turnStartTimes.delete(agent.id);
      else this.turnStartTimes.set(agent.id, nowTs);
    }

    if (
      deltaUncached === 0 &&
      deltaCached === 0 &&
      deltaOutput === 0 &&
      (deltaReportedCost === undefined || deltaReportedCost === 0)
    ) {
      this.persistBaselineOnly(agent.id, existing);
      if (!isStepProvider && turnFinished) {
        this.settleInFlightCalibrations();
      }
      return false;
    }

    return this.recordNormalizedDelta({
      ts: nowTs,
      startedAt,
      agentId: agent.id,
      reportId: existing.reportId,
      provider,
      model,
      turnId,
      uncachedInputTokens: deltaUncached,
      cachedInputTokens: deltaCached,
      outputTokens: deltaOutput,
      reportedCostUsd: deltaReportedCost,
      hasReportedCost: effectiveHasReportedCost,
      mode: isStepProvider ? 'step' : 'delta',
      isNewTurn,
      tracker: existing,
      settleDeferred: !isStepProvider && turnFinished,
    });
  }

  private persistBaselineOnly(agentId: string, tracker: AgentUsageTracker): void {
    const saved = this.store.state.agentBaselines?.[agentId];
    if (
      saved &&
      saved.provider === tracker.provider &&
      saved.model === tracker.model &&
      Math.abs(saved.lastReportedCostUsd - tracker.lastReportedCostUsd) < 1e-9 &&
      Boolean(saved.costBaselineUnknown) === tracker.costBaselineUnknown &&
      (saved.reportId ?? null) === tracker.reportId
    ) {
      return;
    }
    const ts = this.now();
    this.store.mutate((state) => {
      const baselines = (state.agentBaselines ??= {});
      baselines[agentId] = toBaselineRecord(tracker, ts);
    });
  }

  private recordNormalizedDelta(input: {
    ts: number;
    startedAt: number;
    agentId: string;
    reportId: string | null;
    provider: string;
    model: string;
    turnId: string | null;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reportedCostUsd: number | undefined;
    hasReportedCost: boolean;
    mode: 'delta' | 'step';
    isNewTurn: boolean;
    tracker: AgentUsageTracker;
    settleDeferred: boolean;
  }): boolean {
    const priced = estimateUsageCost(
      {
        provider: input.provider,
        model: input.model,
        uncachedInputTokens: input.uncachedInputTokens,
        cachedInputTokens: input.cachedInputTokens,
        outputTokens: input.outputTokens,
        reportedCostUsd: input.reportedCostUsd,
        hasReportedCost: input.hasReportedCost,
      },
      this.store.state.pricingOverrides,
    );

    const inFlight = input.settleDeferred ? this.currentInFlightScopes() : undefined;
    this.store.mutate((state: TelemetryState) => {
      const baselines = (state.agentBaselines ??= {});
      baselines[input.agentId] = toBaselineRecord(input.tracker, input.ts);
      appendUsageEvent(
        state,
        {
          id: this.makeId(),
          ts: input.ts,
          ...(input.startedAt < input.ts ? { startedAt: input.startedAt } : {}),
          agentId: input.agentId,
          ...(input.reportId ? { reportId: input.reportId } : {}),
          provider: input.provider,
          model: input.model,
          turnId: input.turnId,
          uncachedInputTokens: input.uncachedInputTokens,
          cachedInputTokens: input.cachedInputTokens,
          outputTokens: input.outputTokens,
          costUsd: roundUsd(priced.costUsd),
          costSource: priced.costSource,
          mode: input.mode,
        },
        { isNewTurn: input.isNewTurn },
      );
      if (input.settleDeferred) {
        settleDeferredCalibrations(state, input.ts, this.makeId, { inFlight });
      }
    });
    return true;
  }

  dashboard(
    connected: boolean,
    query: {
      period: UsagePeriod;
      offset?: number;
      provider?: string;
      model?: string;
      tzOffsetMinutes?: number;
    },
  ): UsageDashboardOutput {
    return buildUsageDashboard(this.store.state, { connected, ...query }, this.now(), {
      inFlight: this.currentInFlightScopes(),
    });
  }

  summary(connected: boolean, tzOffsetMinutes = 0): UsageSummaryOutput {
    return buildUsageSummary(this.store.state, connected, this.now(), tzOffsetMinutes, {
      inFlight: this.currentInFlightScopes(),
    });
  }

  async savePricing(rules: ModelPriceRule[]): Promise<ModelPriceRule[]> {
    const clean = rules.map((r) => ({ ...r, builtin: false }));
    await this.store.mutateAndFlush((state) => {
      state.pricingOverrides = clean;
      state.updatedAt = this.now();
    });
    return clean;
  }

  async manage(action: 'reset-calibration' | 'clear-history' | 'export'): Promise<{
    ok: boolean;
    exportedJson?: string;
  }> {
    if (action === 'export') {
      const payload = {
        exportedAt: new Date(this.now()).toISOString(),
        quotas: buildQuotaCards(this.store.state, this.now()),
        state: this.store.state,
      };
      return { ok: true, exportedJson: JSON.stringify(payload, null, 2) };
    }
    if (action === 'reset-calibration') {
      await this.store.mutateAndFlush((state) => {
        state.calibrationSamples = {};
        state.calibrationAnchors = {};
        for (const [k, list] of Object.entries(state.quotaSnapshots)) {
          const last = list.at(-1);
          if (last) state.quotaSnapshots[k] = [last];
        }
        state.updatedAt = this.now();
      });
      return { ok: true };
    }
    // clear-history (preserves user pricing overrides, latest quota snapshots, and active session cost baselines)
    await this.store.mutateAndFlush((state) => {
      const overrides = state.pricingOverrides;
      const baselines = state.agentBaselines;
      const latestSnapshots: typeof state.quotaSnapshots = {};
      for (const [k, list] of Object.entries(state.quotaSnapshots)) {
        const last = list.at(-1);
        if (last) latestSnapshots[k] = [last];
      }
      const next = freshTelemetryState(this.now());
      next.pricingOverrides = overrides;
      next.quotaSnapshots = latestSnapshots;
      if (baselines) next.agentBaselines = baselines;
      Object.assign(state, next);
    });
    return { ok: true };
  }
}
