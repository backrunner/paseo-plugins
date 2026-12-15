import { randomUUID } from 'node:crypto';
import type { UsageReportEntry } from '@getpaseo/protocol/messages';
import {
  appendUsageEvent,
  buildQuotaCards,
  buildUsageDashboard,
  buildUsageSummary,
  recordQuotaSnapshots,
  type IncomingQuotaWindow,
} from '../shared/calibration';
import {
  estimateUsageCost,
  normalizeModelName,
  normalizeProviderName,
  normalizeUsageTokens,
  roundUsd,
  type ModelPriceRule,
} from '../shared/pricing';
import {
  freshTelemetryState,
  type UsageDashboardOutput,
  type UsagePeriod,
  type UsageSummaryOutput,
} from '../shared/usage-model';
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
  contextWindowUsedTokens: number;
}

interface AgentUsageTracker {
  provider: string;
  model: string;
  lastTurnId: string | null;
  countedTurnId: string | null;
  lastRaw: RawUsageSignature;
  lastNormalized: {
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reportedCostUsd: number;
  };
}

function readRawSignature(usage: Agent['lastUsage']): RawUsageSignature | null {
  if (!usage) return null;
  const inputTokens = finiteNonNeg(usage.inputTokens);
  const cachedInputTokens = finiteNonNeg(usage.cachedInputTokens);
  const outputTokens = finiteNonNeg(usage.outputTokens);
  const totalCostUsd = finiteNonNeg(usage.totalCostUsd);
  const contextWindowUsedTokens = finiteNonNeg(usage.contextWindowUsedTokens);
  if (inputTokens === 0 && cachedInputTokens === 0 && outputTokens === 0 && totalCostUsd === 0) {
    return null;
  }
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalCostUsd,
    contextWindowUsedTokens,
  };
}

function sameRawSignature(a: RawUsageSignature, b: RawUsageSignature): boolean {
  return (
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.outputTokens === b.outputTokens &&
    Math.abs(a.totalCostUsd - b.totalCostUsd) < 1e-9 &&
    a.contextWindowUsedTokens === b.contextWindowUsedTokens
  );
}

function finiteNonNeg(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function extractQuotaWindows(entries: readonly UsageReportEntry[]): IncomingQuotaWindow[] {
  const out: IncomingQuotaWindow[] = [];
  for (const entry of entries) {
    if (entry.report.status !== 'available') continue;
    const fetchedAt = Date.parse(entry.fetchedAt);
    const ts = Number.isFinite(fetchedAt) ? fetchedAt : Date.now();
    for (const w of entry.report.windows) {
      const usedPct =
        typeof w.usedPct === 'number' && Number.isFinite(w.usedPct)
          ? w.usedPct
          : typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct)
            ? 100 - w.remainingPct
            : null;
      if (usedPct === null || usedPct < 0 || usedPct > 100) continue;
      const remainingPct =
        typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct)
          ? w.remainingPct
          : Math.max(0, 100 - usedPct);
      out.push({
        reportId: entry.id,
        sourceId: entry.sourceId,
        sourceLabel: entry.sourceLabel,
        accountLabel: entry.account?.label ?? null,
        planLabel: entry.report.planLabel ?? null,
        fetchedAt: ts,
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
  private stopObserver: (() => void) | null = null;
  private quotaTimer: ReturnType<typeof setInterval> | null = null;
  private initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  private lastQuotaPollAt = 0;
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
            this.observeAgent(agent, { seedOnly: !this.trackers.has(agent.id) });
          }
        },
        onUpsert: (agent) => {
          this.observeAgent(agent, { seedOnly: false });
        },
        onRemove: (agentId) => {
          this.trackers.delete(agentId);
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

  /**
   * Called from `agent.turn.before` hook so untracked agents have a baseline before new output.
   */
  async onTurnBefore(agentId: string): Promise<void> {
    if (this.stopped || this.trackers.has(agentId)) return;
    try {
      const snap = await this.bridge.snapshot(agentId);
      this.observeAgent(snap, { seedOnly: true });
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
      const snap = await this.bridge.snapshot(agentId);
      this.observeAgent(snap, { seedOnly: false, turnId: turnId ?? null });
    } catch {
      // Ignore transient host errors.
    }
    if (this.now() - this.lastQuotaPollAt >= TURN_AFTER_QUOTA_THROTTLE_MS) {
      void this.pollCachedQuota();
    }
  }

  /**
   * Piggyback ingestion of Paseo UsageReportEntry[] already fetched elsewhere (zero extra requests).
   */
  ingestUsageReports(entries: readonly UsageReportEntry[]): number {
    if (this.stopped || !entries.length) return 0;
    const windows = extractQuotaWindows(entries);
    if (!windows.length) return 0;
    return this.store.mutate((state) =>
      recordQuotaSnapshots(state, windows, this.now(), this.makeId),
    );
  }

  async pollCachedQuota(): Promise<void> {
    if (this.stopped || typeof this.bridge.cachedUsageList !== 'function') return;
    this.lastQuotaPollAt = this.now();
    try {
      const entries = await this.bridge.cachedUsageList();
      this.ingestUsageReports(entries);
    } catch {
      // Never fail or spam retries on cached quota read failure.
    }
  }

  /**
   * Core pure-Paseo token delta/step extractor.
   *
   * - Codex / OpenAI: `lastUsage` represents each individual model step (`last_token_usage`),
   *   so every distinct non-zero step change is recorded directly (`mode: 'step'`).
   * - Claude / Antigravity / others: `lastUsage` is cumulative over the turn/session,
   *   so we record monotonic deltas (`curr - prev`), or reset cleanly when counters drop (`mode: 'delta'`).
   */
  observeAgent(
    agent: Pick<Agent, 'id' | 'provider' | 'model' | 'lastUsage' | 'activeTurn' | 'internal'>,
    options: { seedOnly?: boolean; turnId?: string | null } = {},
  ): boolean {
    if (this.stopped || agent.internal) return false;
    const raw = readRawSignature(agent.lastUsage);
    const provider = normalizeProviderName(agent.provider);
    const model = normalizeModelName(agent.model, agent.provider);
    const turnId = options.turnId ?? agent.activeTurn?.turnId ?? null;

    if (!raw) {
      // Remember tracker existence even before first usage arrives so subsequent usage is not treated as pre-existing seed.
      if (!this.trackers.has(agent.id)) {
        this.trackers.set(agent.id, {
          provider,
          model,
          lastTurnId: turnId,
          countedTurnId: null,
          lastRaw: {
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            totalCostUsd: 0,
            contextWindowUsedTokens: 0,
          },
          lastNormalized: {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            reportedCostUsd: 0,
          },
        });
      }
      return false;
    }

    const norm = normalizeUsageTokens(provider, raw);
    const existing = this.trackers.get(agent.id);

    if (options.seedOnly || !existing) {
      this.trackers.set(agent.id, {
        provider,
        model,
        lastTurnId: turnId,
        countedTurnId: turnId,
        lastRaw: raw,
        lastNormalized: {
          uncachedInputTokens: norm.uncachedInputTokens,
          cachedInputTokens: norm.cachedInputTokens,
          outputTokens: norm.outputTokens,
          reportedCostUsd: raw.totalCostUsd,
        },
      });
      // If not seedOnly and this is a brand-new agent observed for the first time with usage
      // (e.g. created after startup and immediately delivered usage), record it!
      if (options.seedOnly) return false;
      return this.recordNormalizedDelta({
        agentId: agent.id,
        provider,
        model,
        turnId,
        uncachedInputTokens: norm.uncachedInputTokens,
        cachedInputTokens: norm.cachedInputTokens,
        outputTokens: norm.outputTokens,
        reportedCostUsd: raw.totalCostUsd,
        mode: STEP_BASED_PROVIDERS.has(provider) ? 'step' : 'delta',
        isNewTurn: true,
      });
    }

    // Exact duplicate snapshot (e.g. agent_update followed by agent.turn.after fetch) -> ignore!
    if (
      sameRawSignature(existing.lastRaw, raw) &&
      existing.provider === provider &&
      existing.model === model
    ) {
      return false;
    }

    const isStepProvider = STEP_BASED_PROVIDERS.has(provider);
    const providerOrModelChanged = existing.provider !== provider || existing.model !== model;
    const isNewTurn =
      turnId !== null
        ? existing.countedTurnId !== turnId
        : providerOrModelChanged || !isStepProvider;

    let deltaUncached = 0;
    let deltaCached = 0;
    let deltaOutput = 0;
    let deltaReportedCost = 0;

    if (isStepProvider) {
      // Codex/OpenAI reports per-step usage; every distinct change is a new step.
      deltaUncached = norm.uncachedInputTokens;
      deltaCached = norm.cachedInputTokens;
      deltaOutput = norm.outputTokens;
      deltaReportedCost = raw.totalCostUsd;
    } else {
      const prev = existing.lastNormalized;
      const isMonotonic =
        !providerOrModelChanged &&
        norm.uncachedInputTokens >= prev.uncachedInputTokens &&
        norm.cachedInputTokens >= prev.cachedInputTokens &&
        norm.outputTokens >= prev.outputTokens &&
        raw.totalCostUsd + 1e-9 >= prev.reportedCostUsd;

      if (isMonotonic) {
        deltaUncached = norm.uncachedInputTokens - prev.uncachedInputTokens;
        deltaCached = norm.cachedInputTokens - prev.cachedInputTokens;
        deltaOutput = norm.outputTokens - prev.outputTokens;
        deltaReportedCost = Math.max(0, raw.totalCostUsd - prev.reportedCostUsd);
      } else {
        // Counters reset for a new turn / reopened session / switched model
        deltaUncached = norm.uncachedInputTokens;
        deltaCached = norm.cachedInputTokens;
        deltaOutput = norm.outputTokens;
        deltaReportedCost = raw.totalCostUsd;
      }
    }

    existing.provider = provider;
    existing.model = model;
    existing.lastTurnId = turnId;
    if (turnId !== null && (deltaUncached > 0 || deltaCached > 0 || deltaOutput > 0)) {
      existing.countedTurnId = turnId;
    }
    existing.lastRaw = raw;
    existing.lastNormalized = {
      uncachedInputTokens: norm.uncachedInputTokens,
      cachedInputTokens: norm.cachedInputTokens,
      outputTokens: norm.outputTokens,
      reportedCostUsd: raw.totalCostUsd,
    };

    if (deltaUncached === 0 && deltaCached === 0 && deltaOutput === 0 && deltaReportedCost === 0) {
      return false;
    }

    return this.recordNormalizedDelta({
      agentId: agent.id,
      provider,
      model,
      turnId,
      uncachedInputTokens: deltaUncached,
      cachedInputTokens: deltaCached,
      outputTokens: deltaOutput,
      reportedCostUsd: deltaReportedCost,
      mode: isStepProvider ? 'step' : 'delta',
      isNewTurn,
    });
  }

  private recordNormalizedDelta(input: {
    agentId: string;
    provider: string;
    model: string;
    turnId: string | null;
    uncachedInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    reportedCostUsd: number;
    mode: 'delta' | 'step';
    isNewTurn: boolean;
  }): boolean {
    const priced = estimateUsageCost(
      {
        provider: input.provider,
        model: input.model,
        uncachedInputTokens: input.uncachedInputTokens,
        cachedInputTokens: input.cachedInputTokens,
        outputTokens: input.outputTokens,
        reportedCostUsd: input.reportedCostUsd,
      },
      this.store.state.pricingOverrides,
    );

    const ts = this.now();
    this.store.mutate((state) => {
      appendUsageEvent(
        state,
        {
          id: this.makeId(),
          ts,
          agentId: input.agentId,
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
    return buildUsageDashboard(this.store.state, { connected, ...query }, this.now());
  }

  summary(connected: boolean, tzOffsetMinutes = 0): UsageSummaryOutput {
    return buildUsageSummary(this.store.state, connected, this.now(), tzOffsetMinutes);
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
        state.updatedAt = this.now();
      });
      return { ok: true };
    }
    // clear-history (preserves user pricing overrides & latest quota snapshots)
    await this.store.mutateAndFlush((state) => {
      const overrides = state.pricingOverrides;
      const latestSnapshots: typeof state.quotaSnapshots = {};
      for (const [k, list] of Object.entries(state.quotaSnapshots)) {
        const last = list.at(-1);
        if (last) latestSnapshots[k] = [last];
      }
      const next = freshTelemetryState(this.now());
      next.pricingOverrides = overrides;
      next.quotaSnapshots = latestSnapshots;
      Object.assign(state, next);
    });
    return { ok: true };
  }
}
