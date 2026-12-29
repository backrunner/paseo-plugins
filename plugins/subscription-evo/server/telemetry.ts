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
import { readClaudeUsage, type ClaudeUsageDetails } from './claude-usage';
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
  Partial<Pick<Agent, 'cwd' | 'runtimeInfo' | 'persistence' | 'usageScopeKey' | 'status'>>;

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
  const provider = normalizeProviderName(agent.provider);
  if (
    normalizeProviderName(agent.persistence?.provider) === provider &&
    agent.persistence?.sessionId
  )
    return agent.persistence.sessionId;
  return normalizeProviderName(agent.runtimeInfo?.provider) === provider
    ? (agent.runtimeInfo?.sessionId ?? null)
    : null;
}

// The picker can change before runtimeInfo refreshes, or while the prior turn
// is finishing. Prefer an explicit Claude selection over a stale family. Runtime
// resolution is useful for "default", family aliases and non-Claude providers.
function selectedModel(agent: ObservedAgentInput, configured: string, pickerObserved: boolean) {
  const provider = normalizeProviderName(agent.provider);
  const runtime = agent.runtimeInfo;
  const valid =
    runtime &&
    normalizeProviderName(runtime.provider) === provider &&
    (!runtime.sessionId || runtime.sessionId === extractSessionId(agent));
  const resolved = valid ? runtime.model?.trim() : undefined;
  if (provider === 'claude' && configured.startsWith('claude-')) {
    const actual = normalizeModelName(resolved, provider);
    if (actual.startsWith(configured + '-') && !/-\d/.test(configured)) return actual;
    if (
      actual.startsWith('claude-') &&
      actual !== configured &&
      !configured.startsWith(actual + '-') &&
      !pickerObserved
    ) {
      // A detached final snapshot offers no way to identify which side
      // changed. Keep the cost in the account total without guessing a family.
      return 'unknown';
    }
    return configured;
  }
  return resolved && !/^(default|unknown|auto)$/i.test(resolved)
    ? normalizeModelName(resolved, provider)
    : configured;
}

type Observation = {
  seedOnly?: boolean;
  turnId?: string | null;
  turnEnded?: boolean;
  details?: ClaudeUsageDetails;
};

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
 * Paseo token usage and quota calibration collector.
 *
 * - Optional Claude verification reads only the exact local session on new results.
 * - Never triggers `forceRefresh: true` upstream quota calls (only reads Paseo's 5-min cache
 *   and piggybacks on reports already fetched by UsageMonitor).
 */
export class TelemetryCollector {
  private trackers = new Map<string, AgentUsageTracker>();
  private liveSeeded = new Set<string>();
  private runningTurns = new Map<
    string,
    { turnId: string; provider: string; sessionId: string | null; model: string; selection: string }
  >();
  private verifying = new Map<string, Promise<void>>();
  private turnStartTimes = new Map<string, { sinceTs: number; afterDelta?: boolean }>();
  private stopObserver: (() => void) | null = null;
  private quotaTimer: ReturnType<typeof setInterval> | null = null;
  private initialQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  private lastQuotaPollAt = 0;
  private quotaPollInFlight: Promise<void> | null = null;
  private stopped = false;
  private closing = false;

  constructor(
    readonly store: TelemetryStore,
    private readonly bridge: Pick<Bridge, 'snapshot' | 'cachedUsageList' | 'observeAgents'>,
    private readonly now: () => number = Date.now,
    private readonly makeId: () => string = randomUUID,
    private readonly verifyUsage = readClaudeUsage,
  ) {}

  start(): void {
    if (this.stopped) return;
    if (typeof this.bridge.observeAgents === 'function' && !this.stopObserver) {
      this.stopObserver = this.bridge.observeAgents({
        onSnapshot: (agents) => {
          for (const agent of agents) {
            // Seed existing agents on connect/reconnect without fabricating usage spikes.
            void this.observeLive(agent, { seedOnly: !this.liveSeeded.has(agent.id) })?.catch(
              () => {},
            );
          }
          // Now that live in-flight turns are known across all active agents, settle any
          // previously deferred or migrated quota snapshots whose blocking turns have finished.
          this.settleInFlightCalibrations();
        },
        onUpsert: (agent) => {
          void this.observeLive(agent)?.catch(() => {});
        },
        onRemove: (agentId) => {
          this.runningTurns.delete(agentId);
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
    this.closing = true;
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
    await Promise.allSettled(this.verifying.values());
    this.stopped = true;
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
    for (const [agentId, { sinceTs }] of this.turnStartTimes.entries()) {
      const tracker = this.hydrateTracker(agentId);
      if (!tracker || STEP_BASED_PROVIDERS.has(tracker.provider)) continue;
      out.push({
        provider: tracker.provider,
        model: this.runningTurns.get(agentId)?.model ?? tracker.model,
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
    this.runningTurns.delete(agentId);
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
      this.turnStartTimes.set(agentId, { sinceTs: this.now() });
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
        await this.observeLive(snap, { turnId: turnId ?? null, turnEnded: true });
      }
    } catch {
      // Ignore transient host errors.
    }
    await this.verifying.get(agentId);
    const running = this.runningTurns.get(agentId);
    if (!running || !turnId || running.turnId === turnId) this.onAgentInactive(agentId);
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

  // Preserve upsert/turn.after order while a local Claude result is being
  // checked. Other sessions and all ordinary streaming snapshots stay synchronous.
  private observeLive(agent: ObservedAgentInput, options: Observation = {}) {
    if (this.closing) return;
    if (!this.store.state.verifyClaudeUsage && !this.verifying.size) {
      this.observeAgent(agent, options);
      return;
    }
    const prior = this.verifying.get(agent.id);
    const raw = readRawSignature(agent.lastUsage);
    const needsCheck = () => {
      if (
        !this.store.state.verifyClaudeUsage ||
        options.seedOnly ||
        !raw ||
        agent.internal ||
        normalizeProviderName(agent.provider) !== 'claude'
      )
        return false;
      const prev = this.hydrateTracker(agent.id);
      return (
        !prev ||
        !sameRawTokens(prev.lastRaw, raw) ||
        (prev.lastRaw.hasReportedCost && raw.totalCostUsd > prev.lastReportedCostUsd)
      );
    };
    if (!prior && !needsCheck()) {
      this.observeAgent(agent, options);
      return;
    }
    const work = (async () => {
      await prior;
      if (this.stopped) return;
      let details: ClaudeUsageDetails | undefined;
      if (raw && needsCheck()) {
        details = await this.verifyUsage(agent.cwd, extractSessionId(agent), raw, this.now()).catch(
          () => undefined,
        );
      }
      this.observeAgent(agent, { ...options, details });
    })().finally(() => {
      if (this.verifying.get(agent.id) === work) this.verifying.delete(agent.id);
    });
    this.verifying.set(agent.id, work);
    return work;
  }

  /**
   * Token delta/step extractor for runtime snapshots.
   *
   * - Codex / OpenAI: `lastUsage` represents each individual model step (`last_token_usage`),
   *   so every distinct non-zero step change is recorded directly (`mode: 'step'`).
   * - Claude / Antigravity / ACP / others:
   *   - Token counters (`inputTokens`, `cachedInputTokens`, `outputTokens`) are per-turn
   *     (with intra-turn monotonic support when multiple updates share the same non-ACP `turnId`).
   *   - `totalCostUsd` (when reported by Claude or ACP `usage_update`) is session-cumulative across turns,
   *     so we track `lastReportedCostUsd` independently and persist it across reloads and idle session closes.
   */
  observeAgent(agent: ObservedAgentInput, options: Observation = {}): boolean {
    if (this.stopped || agent.internal) return false;
    this.liveSeeded.add(agent.id);

    const raw = readRawSignature(agent.lastUsage);
    const provider = normalizeProviderName(agent.provider);
    const sessionId = extractSessionId(agent);
    const usageScopeKey = agent.usageScopeKey ?? null;
    const isStepProvider = STEP_BASED_PROVIDERS.has(provider);
    const running = this.runningTurns.get(agent.id);
    const sameSession =
      running?.provider === provider &&
      (!running.sessionId || !sessionId || running.sessionId === sessionId);
    const turnId =
      options.turnId ?? agent.activeTurn?.turnId ?? (sameSession ? running.turnId : null);
    const existing = this.hydrateTracker(agent.id);
    // Keep the choice made at the start, not the runtime resolution from
    // the previous turn. Auto and family aliases can resolve much later.
    const active =
      sameSession && running.turnId === turnId && provider === 'claude' ? running : null;
    const selection = active?.selection ?? normalizeModelName(agent.model, agent.provider);
    const pickerObserved =
      !!active ||
      !!agent.activeTurn ||
      !raw ||
      (!!existing && sameRawSignature(existing.lastRaw, raw));
    let model = selectedModel(agent, selection, pickerObserved);
    if (
      active &&
      active.model.startsWith('claude-') &&
      (!model.startsWith('claude-') || active.model.startsWith(model + '-'))
    ) {
      // Idle snapshots may drop runtimeInfo or only retain the family alias.
      model = active.model;
    }
    const turnFinished =
      Boolean(options.turnEnded) ||
      (!agent.activeTurn && (!agent.status || !['running', 'initializing'].includes(agent.status)));
    if (turnFinished || !sameSession) this.runningTurns.delete(agent.id);
    if (running && (!sameSession || running.turnId !== turnId))
      this.turnStartTimes.delete(agent.id);
    if (agent.activeTurn && !turnFinished) {
      this.runningTurns.set(agent.id, {
        turnId: agent.activeTurn.turnId,
        selection,
        model,
        sessionId,
        provider,
      });
    }
    if (options.details) model = options.details.model;

    // The host repeats the original start on every update. It can refine the
    // first interval, but later deltas begin where the last one ended.
    if (!isStepProvider && agent.activeTurn && !options.turnEnded) {
      const prev = this.turnStartTimes.get(agent.id);
      const parsed = agent.activeTurn.startedAt ? Date.parse(agent.activeTurn.startedAt) : NaN;
      if (!prev?.afterDelta && parsed > 0 && (!prev || parsed < prev.sinceTs)) {
        this.turnStartTimes.set(agent.id, { sinceTs: parsed });
      } else if (!prev) {
        this.turnStartTimes.set(agent.id, { sinceTs: this.now() });
      }
    }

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
          existing.reportId = null;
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
      // Claude publishes usage at completion. A turn in progress still
      // carries the last completed turn's counters across a plugin reload.
      const priorResult = provider === 'claude' && agent.activeTurn;
      const priorTracker =
        existing &&
        existing.provider === provider &&
        !sessionChanged &&
        sameRawSignature(existing.lastRaw, raw)
          ? existing
          : undefined;
      const tracker: AgentUsageTracker = {
        provider,
        model,
        sessionId: sessionId ?? existing?.sessionId ?? null,
        usageScopeKey: usageScopeKey ?? existing?.usageScopeKey ?? null,
        reportId: existing && existing.provider === provider ? existing.reportId : null,
        lastTurnId: priorResult ? (priorTracker?.lastTurnId ?? null) : turnId,
        countedTurnId: priorResult ? (priorTracker?.countedTurnId ?? null) : turnId,
        lastRaw: raw,
        lastNormalized: {
          uncachedInputTokens: norm.uncachedInputTokens,
          cachedInputTokens: norm.cachedInputTokens,
          outputTokens: norm.outputTokens,
        },
        lastReportedCostUsd: preservedCost,
        costBaselineUnknown:
          !raw.hasReportedCost && (provider === 'claude' || !!priorTracker?.costBaselineUnknown),
      };
      this.trackers.set(agent.id, tracker);
      this.persistBaselineOnly(agent.id, tracker);
      return false;
    }

    const nowTs = this.now();
    const observedTurnStart = this.turnStartTimes.get(agent.id)?.sinceTs;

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
        costBaselineUnknown: provider === 'claude' && !raw.hasReportedCost,
      };
      this.trackers.set(agent.id, tracker);
      const startedAt =
        !isStepProvider && observedTurnStart !== undefined && observedTurnStart <= nowTs
          ? observedTurnStart
          : nowTs;
      if (!isStepProvider && turnFinished) this.turnStartTimes.delete(agent.id);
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
        details: options.details,
        tracker,
        settleDeferred: !isStepProvider && turnFinished,
      });
    }

    // Exact duplicate snapshot (e.g. agent_update followed by agent.turn.after fetch) -> ignore!
    if (sameRawSignature(existing.lastRaw, raw)) {
      // Paseo retains lastUsage on picker and lifecycle changes. Updating
      // metadata must not move the old charge into another model's bucket.
      if (
        existing.provider !== provider ||
        (existing.sessionId && sessionId && existing.sessionId !== sessionId)
      ) {
        existing.lastReportedCostUsd = 0;
        existing.reportId = null;
        existing.costBaselineUnknown = !isStepProvider;
      }
      existing.provider = provider;
      existing.model = model;
      existing.sessionId = sessionId ?? existing.sessionId;
      existing.usageScopeKey = usageScopeKey ?? existing.usageScopeKey;
      this.persistBaselineOnly(agent.id, existing);
      if (!isStepProvider && turnFinished && this.turnStartTimes.delete(agent.id)) {
        this.settleInFlightCalibrations();
      }
      return false;
    }

    const providerChanged = existing.provider !== provider;
    const providerOrModelChanged = providerChanged || existing.model !== model;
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

    // Two Claude turns can have identical token counts. A new result with
    // a rising cumulative bill is evidence of a new turn, unlike a picker change.
    const repeatedCounts =
      provider === 'claude' &&
      existing.lastRaw.hasReportedCost &&
      raw.totalCostUsd > existing.lastReportedCostUsd &&
      (turnId === null || isNewTurn);
    const tokensUnchanged =
      sameRawTokens(existing.lastRaw, raw) &&
      !sessionChanged &&
      !providerChanged &&
      !repeatedCounts;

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
        if (!providerChanged && !sessionChanged && existing.costBaselineUnknown) {
          // A resumed session total has no known origin. Even a plausible
          // amount may include earlier turns. Price this turn by its tokens
          // and use the new cumulative value only as the next baseline.
          deltaReportedCost = undefined;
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

    if (providerChanged || sessionChanged) existing.reportId = null;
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
    } else if (provider === 'claude' && (deltaUncached || deltaCached || deltaOutput)) {
      // An estimated turn bridges a gap in the cumulative series. Subtracting
      // an older total on the next turn would bill this one again.
      existing.costBaselineUnknown = true;
    } else if (sessionChanged || providerChanged) {
      existing.lastReportedCostUsd = 0;
      existing.costBaselineUnknown = false;
    }

    const startedAt =
      !isStepProvider && observedTurnStart !== undefined && observedTurnStart <= nowTs
        ? observedTurnStart
        : nowTs;
    if (!isStepProvider && turnFinished) this.turnStartTimes.delete(agent.id);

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
      details: options.details,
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
      saved.lastTurnId === tracker.lastTurnId &&
      saved.countedTurnId === tracker.countedTurnId &&
      (saved.sessionId ?? null) === tracker.sessionId &&
      sameRawTokens(
        { ...saved.lastRaw, hasReportedCost: !!saved.lastRaw.hasReportedCost },
        tracker.lastRaw,
      ) &&
      saved.lastRaw.totalCostUsd === tracker.lastRaw.totalCostUsd &&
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
    details?: ClaudeUsageDetails;
    tracker: AgentUsageTracker;
    settleDeferred: boolean;
  }): boolean {
    const priced = estimateUsageCost(
      {
        provider: input.provider,
        model: input.model,
        cacheWriteTokens: input.details?.cacheWriteTokens,
        oneHourTokens: input.details?.oneHourTokens,
        uncachedInputTokens: input.uncachedInputTokens,
        cachedInputTokens: input.cachedInputTokens,
        outputTokens: input.outputTokens,
        reportedCostUsd: input.reportedCostUsd,
        hasReportedCost: input.hasReportedCost,
      },
      this.store.state.pricingOverrides,
    );

    if (input.mode === 'delta' && !input.settleDeferred) {
      this.turnStartTimes.set(input.agentId, { sinceTs: input.ts, afterDelta: true });
    }
    // An ACP usage_update may follow the token counters. Once an estimate
    // was charged, the next cumulative total can only seed the baseline.
    if (
      input.mode === 'delta' &&
      input.turnId?.startsWith('acp:') &&
      !input.tracker.lastRaw.hasReportedCost &&
      priced.costSource === 'estimated' &&
      priced.costUsd > 0
    ) {
      input.tracker.costBaselineUnknown = true;
    }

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
          ...(input.details ? { cacheWriteTokens: input.details.cacheWriteTokens } : {}),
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
