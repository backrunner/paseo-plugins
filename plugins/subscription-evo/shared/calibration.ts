import {
  estimateUsageCost,
  maxPlausibleTurnCostUsd,
  normalizeModelName,
  normalizeProviderName,
  roundUsd,
} from './pricing';
import {
  CURRENT_CALIBRATION_VERSION,
  parseUtcDayKey,
  parseUtcHourKey,
  utcDayKey,
  utcHourKey,
  type CalibratedWindowCard,
  type CalibrationAnchorRecord,
  type CalibrationSample,
  type ModelQuotaShare,
  type QuotaSnapshotRecord,
  type TelemetryState,
  type UsageBucket,
  type UsageDashboardOutput,
  type UsageEventRecord,
  type UsageModelBreakdown,
  type UsagePeriod,
  type UsageProviderBreakdown,
  type UsageSeriesPoint,
  type UsageSummaryOutput,
} from './usage-model';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const RECENT_EVENT_RETENTION_MS = 14 * DAY_MS;
const HOURLY_BUCKET_RETENTION_MS = 45 * DAY_MS;
const DAILY_BUCKET_RETENTION_MS = 400 * DAY_MS;
const SNAPSHOT_RETENTION_MS = 14 * DAY_MS;
const AGENT_BASELINE_RETENTION_MS = 30 * DAY_MS;
const MAX_RECENT_EVENTS = 6000;
const MAX_SNAPSHOTS_PER_WINDOW = 200;
const MAX_CALIBRATION_SAMPLES_PER_WINDOW = 60;
const CALIBRATION_SAMPLE_RETENTION_MS = 45 * DAY_MS;
const MIN_RETAINED_SAMPLES_PER_WINDOW = 3;
const SAMPLE_INDEX_HALFLIFE = 8;
const SAMPLE_TIME_HALFLIFE_MS = 7 * DAY_MS;
const MAX_AGENT_BASELINES = 500;
const MIN_CALIBRATION_DELTA_PCT = 1.0;
const MIN_FRACTIONAL_CYCLE_END_DELTA_PCT = 0.5;
const MIN_FRACTIONAL_PROVISIONAL_DELTA_PCT = 0.25;
const SETTLE_TURN_END_GRACE_MS = 60_000;
export const MAX_INFLIGHT_HOLD_MS = 2 * HOUR_MS;
const RESET_TIMESTAMP_TOLERANCE_MS = 15 * 60_000;

export interface IncomingQuotaWindow {
  reportId: string;
  sourceId: string;
  sourceLabel: string;
  accountLabel?: string | null;
  planLabel?: string | null;
  fetchedAt: number;
  windowId: string;
  windowLabel: string;
  shortLabel?: string | null;
  durationSeconds?: number | null;
  usedPct: number;
  remainingPct: number;
  resetsAt?: string | null;
}

export interface InFlightTurnScope {
  provider: string;
  model: string;
  reportId?: string | null;
  sinceTs: number;
}

export interface QuotaCalibrationOptions {
  inFlight?: readonly InFlightTurnScope[];
}

export function quotaWindowKey(reportId: string, windowId: string): string {
  return `${reportId}::${windowId}`;
}

const USAGE_SOURCE_ALIASES = new Map<string, string>([
  ['anthropic', 'claude'],
  ['copilot', 'copilot'],
  ['github-copilot', 'copilot'],
  ['github_copilot', 'copilot'],
  ['glm', 'zai'],
  ['glm-acp-agent', 'zai'],
  ['zai', 'zai'],
  ['z.ai', 'zai'],
  ['z-ai', 'zai'],
  ['kimi', 'kimi'],
  ['kimi-cli', 'kimi'],
  ['moonshot', 'kimi'],
]);

const GENERIC_WINDOW_SCOPES = new Set([
  'default',
  'global',
  'all',
  'account',
  'session',
  'primary',
  'secondary',
  'general',
  'total',
]);

function canonicalUsageSource(name: string): string {
  const norm = normalizeProviderName(name);
  return USAGE_SOURCE_ALIASES.get(norm) ?? norm;
}

function normalizeSlug(value: string): string {
  return value.trim().toLowerCase().replace(/[._]+/g, '-');
}

/**
 * Maps a Paseo quota report window to the `(provider, model)` traffic it meters.
 */
export function matchesWindowScope(
  sourceId: string,
  windowId: string,
  provider: string,
  model: string,
): boolean {
  const src = canonicalUsageSource(sourceId);
  const prov = canonicalUsageSource(provider);
  const win = windowId.trim().toLowerCase();
  const mod = normalizeModelName(model, provider).toLowerCase();

  if (src !== prov) return false;

  if (src === 'claude') {
    const slug = normalizeSlug(win);
    const scoped =
      /(?:^|[-:])(?:model-)?(?:claude-)?(fable|opus|sonnet|haiku|mythos)((?:-\d+)*)(?=$|[-:])/.exec(
        slug,
      );
    if (scoped) {
      const family = /^claude-(fable|opus|sonnet|haiku|mythos)((?:-\d+)*)(?:-preview)?$/.exec(mod);
      return (
        !!family &&
        family[1] === scoped[1] &&
        (!scoped[2] || family[2] === scoped[2] || family[2]!.startsWith(scoped[2] + '-'))
      );
    }
    // An unrecognized model-specific allowance is never account-wide.
    if (/(?:^|[-:])model-/.test(slug)) return false;
  }

  if (src === 'antigravity') {
    if (win.startsWith('gemini')) return mod.includes('gemini');
    if (win.startsWith('3p') || win.includes('third')) return !mod.includes('gemini');
  }

  // Model- or feature-scoped windows formatted as `<scope>:<window>` (e.g. `gpt-5.3-codex-spark:five_hour`)
  const colonIdx = win.indexOf(':');
  if (colonIdx > 0) {
    const rawScope = win.slice(0, colonIdx).trim();
    if (rawScope && !GENERIC_WINDOW_SCOPES.has(rawScope)) {
      if (src === 'antigravity' && (rawScope === 'gemini' || rawScope === '3p')) {
        return true;
      }
      const normScope = normalizeSlug(rawScope);
      const normMod = normalizeSlug(mod);
      if (normMod.includes(normScope)) return true;
      const scopeParts = normScope
        .split('-')
        .filter((part) => part.length > 0 && part !== src && part !== 'model');
      if (scopeParts.length > 0) {
        return scopeParts.every((part) => normMod.includes(part));
      }
    }
  }

  return true;
}

function countDistinctReportsBySource(state: TelemetryState): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const snaps of Object.values(state.quotaSnapshots)) {
    const latest = snaps.at(-1);
    if (!latest) continue;
    const src = canonicalUsageSource(latest.sourceId);
    let set = map.get(src);
    if (!set) {
      set = new Set<string>();
      map.set(src, set);
    }
    set.add(latest.reportId);
  }
  return map;
}

function matchesAccountScope(
  windowReportId: string,
  windowSourceId: string,
  eventReportId: string | null | undefined,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (eventReportId) return eventReportId === windowReportId;
  const distinct = reportsBySource.get(canonicalUsageSource(windowSourceId));
  // When only one subscription account exists for this provider, attribution is unambiguous.
  // When multiple accounts share the same provider, require explicit reportId to prevent cross-account contamination.
  return !distinct || distinct.size <= 1;
}

export function sameResetTimestamp(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const cleanA = a?.trim() || null;
  const cleanB = b?.trim() || null;
  if (!cleanA && !cleanB) return true;
  if (!cleanA || !cleanB) return false;
  const msA = Date.parse(cleanA);
  const msB = Date.parse(cleanB);
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return Math.abs(msA - msB) <= RESET_TIMESTAMP_TOLERANCE_MS;
  }
  return cleanA === cleanB;
}

function sameResetCycle(
  prev: { usedPct: number; resetsAt?: string | null },
  curr: { usedPct: number; resetsAt?: string | null },
): boolean {
  if (prev.resetsAt && curr.resetsAt) {
    return sameResetTimestamp(prev.resetsAt, curr.resetsAt);
  }
  if (!prev.resetsAt && !curr.resetsAt) {
    return curr.usedPct + 0.001 >= prev.usedPct;
  }
  // Transition from null resetsAt (0% idle) to active window resetsAt (even if first active reading still rounds to 0%)
  return prev.usedPct === 0 && !prev.resetsAt && Boolean(curr.resetsAt);
}

function planLabelChanged(
  prevPlan: string | null | undefined,
  currPlan: string | null | undefined,
): boolean {
  const a = prevPlan?.trim().toLowerCase() || null;
  const b = currPlan?.trim().toLowerCase() || null;
  return Boolean(a && b && a !== b);
}

function isIntegerReading(pct: number): boolean {
  return Math.abs(pct - Math.round(pct)) < 1e-6;
}

function weightedMedian(samples: readonly { value: number; weight: number }[]): number | null {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a.value - b.value);
  const totalWeight = sorted.reduce((sum, s) => sum + s.weight, 0);
  if (totalWeight <= 0) return null;
  let acc = 0;
  for (const sample of sorted) {
    acc += sample.weight;
    if (acc >= totalWeight / 2) return sample.value;
  }
  return sorted[sorted.length - 1]!.value;
}

function rawMedian(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function tokenCount(
  row: Pick<
    UsageEventRecord,
    'uncachedInputTokens' | 'cachedInputTokens' | 'cacheWriteTokens' | 'outputTokens'
  >,
) {
  return (
    row.uncachedInputTokens + row.cachedInputTokens + (row.cacheWriteTokens ?? 0) + row.outputTokens
  );
}

// Claude reports input, cache reads and writes separately. Old buckets and
// Paseo snapshots without writes cannot supply a cache hit denominator.
function missingCacheWrites(row: UsageBucket | UsageEventRecord) {
  return canonicalUsageSource(row.provider) === 'claude' && row.cacheWriteTokens == null;
}

function partialEstimate(row: UsageBucket | UsageEventRecord) {
  if ('costSource' in row) return row.costSource === 'estimated' && missingCacheWrites(row);
  // Older buckets only distinguished reported costs from token estimates.
  return (
    row.partialCost ??
    ((missingCacheWrites(row) || !!row.incompleteCache) && row.costUsd > row.reportedCostUsd)
  );
}

function addToBucket(
  map: Record<string, UsageBucket>,
  timeKey: string,
  event: UsageEventRecord,
  isNewTurn: boolean,
) {
  const key = `${timeKey}|${event.provider}|${event.model}`;
  const unpricedTokens = event.costSource === 'unpriced' ? tokenCount(event) : 0;
  const existing = map[key];
  if (existing) {
    if (unpricedTokens) existing.unpricedTokens = (existing.unpricedTokens ?? 0) + unpricedTokens;
    existing.partialCost = partialEstimate(existing) || partialEstimate(event);
    if (missingCacheWrites(existing) || missingCacheWrites(event)) existing.incompleteCache = true;
    existing.cacheWriteTokens = (existing.cacheWriteTokens ?? 0) + (event.cacheWriteTokens ?? 0);
    existing.uncachedInputTokens += event.uncachedInputTokens;
    existing.cachedInputTokens += event.cachedInputTokens;
    existing.outputTokens += event.outputTokens;
    existing.costUsd = roundUsd(existing.costUsd + event.costUsd);
    if (event.costSource === 'reported') {
      existing.reportedCostUsd = roundUsd(existing.reportedCostUsd + event.costUsd);
    }
    if (isNewTurn) existing.turns += 1;
    existing.events += 1;
    return;
  }
  map[key] = {
    ...(unpricedTokens ? { unpricedTokens } : {}),
    key: timeKey,
    provider: event.provider,
    model: event.model,
    cacheWriteTokens: event.cacheWriteTokens,
    partialCost: partialEstimate(event),
    uncachedInputTokens: event.uncachedInputTokens,
    cachedInputTokens: event.cachedInputTokens,
    outputTokens: event.outputTokens,
    costUsd: roundUsd(event.costUsd),
    reportedCostUsd: event.costSource === 'reported' ? roundUsd(event.costUsd) : 0,
    turns: isNewTurn ? 1 : 0,
    events: 1,
  };
}

export function appendUsageEvent(
  state: TelemetryState,
  event: UsageEventRecord,
  options: { isNewTurn?: boolean } = {},
) {
  const isNewTurn = options.isNewTurn ?? true;
  addToBucket(state.dailyBuckets, utcDayKey(event.ts), event, isNewTurn);
  addToBucket(state.hourlyBuckets, utcHourKey(event.ts), event, isNewTurn);
  state.recentEvents.push(event);
  state.updatedAt = Math.max(state.updatedAt, event.ts);
}

function hasMatchingInFlightTurn(
  window: { reportId: string; sourceId: string; windowId: string },
  atTs: number,
  inFlight: readonly InFlightTurnScope[] | undefined,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (!inFlight?.length) return false;
  for (const item of inFlight) {
    if (item.sinceTs > atTs || atTs - item.sinceTs > MAX_INFLIGHT_HOLD_MS) continue;
    const unresolved =
      ['unknown', 'auto', 'default'].includes(item.model.toLowerCase()) &&
      canonicalUsageSource(window.sourceId) === canonicalUsageSource(item.provider);
    if (
      !unresolved &&
      !matchesWindowScope(window.sourceId, window.windowId, item.provider, item.model)
    )
      continue;
    if (!matchesAccountScope(window.reportId, window.sourceId, item.reportId, reportsBySource))
      continue;
    return true;
  }
  return false;
}

function eventContributionInWindow(
  ev: UsageEventRecord,
  windowFrom: number,
  windowTo: number,
): number {
  const evEnd = ev.ts;
  const evStart =
    typeof ev.startedAt === 'number' && Number.isFinite(ev.startedAt) && ev.startedAt < evEnd
      ? ev.startedAt
      : evEnd;
  if (evStart === evEnd) {
    return evEnd > windowFrom && evEnd <= windowTo ? 1 : 0;
  }
  if (evEnd <= windowFrom || evStart >= windowTo) return 0;
  if (evStart >= windowFrom && evEnd <= windowTo) return 1;
  const overlap = Math.min(evEnd, windowTo) - Math.max(evStart, windowFrom);
  return overlap > 0 ? Math.min(1, overlap / (evEnd - evStart)) : 0;
}

function isFractionalPair(a: number, b: number): boolean {
  return !isIntegerReading(a) || !isIntegerReading(b);
}

/**
 * Water-filling fair per-provider retention for `recentEvents` so high-frequency step providers
 * (e.g. Codex) never evict low-frequency delta providers (e.g. Antigravity, Claude) from the
 * fine-grained 14-day calibration event window.
 */
export function pruneRecentEventsFairly(
  events: readonly UsageEventRecord[],
  maxEvents: number,
): UsageEventRecord[] {
  if (events.length <= maxEvents) return [...events];
  if (maxEvents <= 0) return [];

  const indicesBySource = new Map<string, number[]>();
  for (let i = 0; i < events.length; i++) {
    const src = canonicalUsageSource(events[i]!.provider);
    let list = indicesBySource.get(src);
    if (!list) {
      list = [];
      indicesBySource.set(src, list);
    }
    list.push(i);
  }

  const groups = [...indicesBySource.values()].sort((a, b) => a.length - b.length);
  let remainingBudget = maxEvents;
  let remainingGroups = groups.length;
  const allocations: number[] = [];

  for (const group of groups) {
    const share = Math.floor(remainingBudget / remainingGroups);
    const keep = Math.min(group.length, share);
    allocations.push(keep);
    remainingBudget -= keep;
    remainingGroups--;
  }

  // Distribute integer-division remainder to the largest groups that still have unkept events.
  for (let i = groups.length - 1; i >= 0 && remainingBudget > 0; i--) {
    const spare = groups[i]!.length - allocations[i]!;
    if (spare <= 0) continue;
    const extra = Math.min(spare, remainingBudget);
    allocations[i] = allocations[i]! + extra;
    remainingBudget -= extra;
  }

  const keepIndices = new Set<number>();
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!;
    const keep = allocations[i]!;
    for (let j = group.length - keep; j < group.length; j++) {
      keepIndices.add(group[j]!);
    }
  }

  const out: UsageEventRecord[] = [];
  for (let i = 0; i < events.length; i++) {
    if (keepIndices.has(i)) out.push(events[i]!);
  }
  return out;
}

// Only evidence for this allowance can establish coverage before a first
// reading. A bucket tells us usage occurred by its end, not at its start.
function trackedBeforeCycle(
  state: TelemetryState,
  window: Pick<IncomingQuotaWindow, 'reportId' | 'sourceId' | 'windowId'>,
  cycleStartMs: number,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  for (const ev of state.recentEvents) {
    if (Math.min(ev.startedAt ?? ev.ts, ev.ts) > cycleStartMs) continue;
    if (!matchesAccountScope(window.reportId, window.sourceId, ev.reportId, reportsBySource))
      continue;
    if (matchesWindowScope(window.sourceId, window.windowId, ev.provider, ev.model)) return true;
  }
  if (!matchesAccountScope(window.reportId, window.sourceId, null, reportsBySource)) return false;
  const matches = (b: UsageBucket, start: number, duration: number) =>
    start > 0 &&
    start + duration <= cycleStartMs &&
    matchesWindowScope(window.sourceId, window.windowId, b.provider, b.model);
  return (
    Object.values(state.hourlyBuckets).some((b) => matches(b, parseUtcHourKey(b.key), HOUR_MS)) ||
    Object.values(state.dailyBuckets).some((b) => matches(b, parseUtcDayKey(b.key), DAY_MS))
  );
}

function syntheticCycleStartAnchor(
  state: TelemetryState,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  prev: { ts: number; resetsAt?: string | null } | undefined,
  record: QuotaSnapshotRecord,
  effectiveTs: number,
): CalibrationAnchorRecord | null {
  if (record.usedPct <= 0) return null;
  if (typeof record.durationSeconds !== 'number' || !Number.isFinite(record.durationSeconds))
    return null;
  if (record.durationSeconds <= 0 || !record.resetsAt) return null;
  const resetsMs = Date.parse(record.resetsAt);
  if (!Number.isFinite(resetsMs)) return null;
  if (effectiveTs > resetsMs + RESET_TIMESTAMP_TOLERANCE_MS) return null;

  const rawStartMs = resetsMs - record.durationSeconds * 1000;
  if (!Number.isFinite(rawStartMs) || rawStartMs >= effectiveTs) return null;

  let cycleStartMs = rawStartMs;
  if (prev) {
    if (prev.resetsAt) {
      const prevResetMs = Date.parse(prev.resetsAt);
      if (Number.isFinite(prevResetMs)) {
        // If the previous snapshot's reset time is still in the future, that cycle has not
        // expired yet (e.g. provider resetsAt drift); never fabricate a 0% cycle start mid-cycle.
        if (prevResetMs > effectiveTs + RESET_TIMESTAMP_TOLERANCE_MS) return null;
        if (prevResetMs < effectiveTs) {
          cycleStartMs = Math.max(cycleStartMs, prevResetMs);
        }
      }
    }
    // If `rawStartMs` predates `prev.ts` by more than tolerance, `prev` was already inside this
    // cycle (not an earlier cycle); never clamp forward across `prev.ts` to invent a 0% anchor.
    if (rawStartMs < prev.ts - RESET_TIMESTAMP_TOLERANCE_MS) return null;
    if (prev.ts < effectiveTs) {
      cycleStartMs = Math.max(cycleStartMs, prev.ts);
    }
  }

  if (cycleStartMs >= effectiveTs) return null;
  if (!prev && !trackedBeforeCycle(state, record, cycleStartMs, reportsBySource)) return null;

  return {
    ts: Math.round(cycleStartMs),
    usedPct: 0,
    resetsAt: record.resetsAt,
    planLabel: record.planLabel ?? null,
    isExactBoundary: true,
    isSyntheticCycleStart: true,
  };
}

function hasStraddlingEvent(
  state: TelemetryState,
  window: { reportId: string; sourceId: string; windowId: string },
  atTs: number,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  ignoreEventIds?: ReadonlySet<string>,
): boolean {
  for (const ev of state.recentEvents) {
    if (ignoreEventIds?.has(ev.id)) continue;
    if (typeof ev.startedAt !== 'number' || !Number.isFinite(ev.startedAt)) continue;
    if (ev.startedAt >= atTs || ev.ts <= atTs) continue;
    if (!matchesWindowScope(window.sourceId, window.windowId, ev.provider, ev.model)) continue;
    if (!matchesAccountScope(window.reportId, window.sourceId, ev.reportId, reportsBySource))
      continue;
    return true;
  }
  return false;
}

function hasEventStartedAfter(
  state: TelemetryState,
  window: { reportId: string; sourceId: string; windowId: string },
  afterTs: number,
  upToTs: number,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  ignoreEventIds?: ReadonlySet<string>,
): boolean {
  for (const ev of state.recentEvents) {
    if (ignoreEventIds?.has(ev.id)) continue;
    if (ev.ts <= afterTs || ev.ts > upToTs) continue;
    if (!matchesWindowScope(window.sourceId, window.windowId, ev.provider, ev.model)) continue;
    if (!matchesAccountScope(window.reportId, window.sourceId, ev.reportId, reportsBySource))
      continue;
    const evStart =
      typeof ev.startedAt === 'number' && Number.isFinite(ev.startedAt) ? ev.startedAt : ev.ts;
    if (evStart > afterTs) return true;
  }
  return false;
}

function emitCalibrationSample(
  state: TelemetryState,
  key: string,
  anchor: CalibrationAnchorRecord,
  target: {
    ts: number;
    reportId: string;
    sourceId: string;
    windowId: string;
    planLabel: string | null;
    resetsAt: string | null;
    usedPct: number;
  },
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  makeId: () => string,
  options: {
    ignoreEventIds?: ReadonlySet<string>;
    minDeltaPct?: number;
  } = {},
): boolean {
  const { ignoreEventIds, minDeltaPct = MIN_CALIBRATION_DELTA_PCT } = options;
  const samples = (state.calibrationSamples[key] ??= []);
  let windowFrom = anchor.ts;
  const windowTo = target.ts;
  let deltaPct = target.usedPct - anchor.usedPct;
  if (deltaPct < minDeltaPct || windowTo < windowFrom) return false;

  // Check if any turn finishing in (anchor.ts, windowTo] actually started during trailing
  // zero-cost `external_usage` slices in the same reset cycle (e.g. long turn when inFlight was not active).
  let earliestMatchingTurnStart = Infinity;
  for (const ev of state.recentEvents) {
    if (ignoreEventIds?.has(ev.id)) continue;
    if (ev.ts <= anchor.ts || ev.ts > windowTo) continue;
    if (!matchesWindowScope(target.sourceId, target.windowId, ev.provider, ev.model)) continue;
    if (!matchesAccountScope(target.reportId, target.sourceId, ev.reportId, reportsBySource))
      continue;
    const evStart =
      typeof ev.startedAt === 'number' && Number.isFinite(ev.startedAt) ? ev.startedAt : ev.ts;
    if (evStart < earliestMatchingTurnStart) earliestMatchingTurnStart = evStart;
  }

  while (samples.length > 0) {
    const tail = samples[samples.length - 1]!;
    if (
      tail.rejectReason === 'external_usage' &&
      tail.deltaCostUsd <= 0.0001 &&
      Math.abs(tail.ts - windowFrom) <= 1000 &&
      sameResetCycle({ usedPct: 0, resetsAt: tail.resetsAt }, target) &&
      !planLabelChanged(tail.planLabel, target.planLabel) &&
      earliestMatchingTurnStart < tail.ts
    ) {
      samples.pop();
      windowFrom = tail.fromTs;
      deltaPct += tail.deltaPct;
    } else {
      break;
    }
  }

  const intervalUsage = collectIntervalUsage(state, target, windowFrom, windowTo, reportsBySource, {
    inclusiveStart: false,
    ignoreEventIds,
  });

  // Hourly bucket backfill has 1-hour boundary resolution; only trust it on >= 1% intervals.
  if (deltaPct < MIN_CALIBRATION_DELTA_PCT && intervalUsage.usedHourlyBackfill) {
    return false;
  }

  const deltaCostUsd = intervalUsage.totalCostUsd;
  const pricedTokens = intervalUsage.pricedTokens;
  const unpricedTokens = intervalUsage.unpricedTokens;

  // For synthetic cycle-start 0% anchors (e.g. first manual refresh in a new 5h cycle),
  // skip emitting a sample when no local Paseo usage occurred rather than raising false external rejects.
  if (anchor.isSyntheticCycleStart && deltaCostUsd <= 0.0001 && unpricedTokens === 0) {
    return false;
  }

  // Use the same history as the dashboard, including confirmed tier changes.
  const { inliers, reference } = selectCalibrationSamples(samples, target.planLabel);
  const baselineMedian = inliers.length >= 3 ? reference : null;

  let valid = true;
  let rejectReason: CalibrationSample['rejectReason'];
  const estimatedBudgetUsd = deltaCostUsd > 0 ? roundUsd(deltaCostUsd / (deltaPct / 100)) : 0;
  const totalIntervalTokens = pricedTokens + unpricedTokens;

  if (
    intervalUsage.partialCost ||
    (unpricedTokens > 0 &&
      (deltaCostUsd <= 0.0001 ||
        (totalIntervalTokens > 0 && unpricedTokens / totalIntervalTokens > 0.05)))
  ) {
    valid = false;
    rejectReason = 'zero_cost';
  } else if (deltaCostUsd <= 0.0001) {
    valid = false;
    rejectReason = 'external_usage';
  } else if (baselineMedian !== null) {
    if (estimatedBudgetUsd < baselineMedian * 0.25) {
      valid = false;
      rejectReason = 'external_usage';
    } else if (estimatedBudgetUsd > baselineMedian * 4.0) {
      valid = false;
      rejectReason = 'outlier';
    }
  }

  samples.push({
    id: makeId(),
    ts: windowTo,
    fromTs: windowFrom,
    reportId: target.reportId,
    sourceId: target.sourceId,
    windowId: target.windowId,
    planLabel: target.planLabel,
    resetsAt: target.resetsAt,
    deltaPct: Math.round(deltaPct * 1000) / 1000,
    deltaCostUsd,
    ...(unpricedTokens > 0 ? { unpricedTokens } : {}),
    estimatedBudgetUsd,
    valid,
    ...(rejectReason ? { rejectReason } : {}),
  });
  if (samples.length > MAX_CALIBRATION_SAMPLES_PER_WINDOW) {
    samples.splice(0, samples.length - MAX_CALIBRATION_SAMPLES_PER_WINDOW);
  }
  return true;
}

function collectPendingCycleSnapshots(
  snaps: readonly QuotaSnapshotRecord[],
  anchor: CalibrationAnchorRecord,
  maxSnapshotTs?: number,
): QuotaSnapshotRecord[] {
  const pending: QuotaSnapshotRecord[] = [];
  for (let i = snaps.length - 1; i >= 0; i--) {
    const snap = snaps[i]!;
    if (snap.ts <= anchor.ts) break;
    if (!sameResetCycle(anchor, snap) || planLabelChanged(anchor.planLabel, snap.planLabel)) {
      if (pending.length > 0) break;
      continue;
    }
    if (maxSnapshotTs !== undefined && snap.ts > maxSnapshotTs) continue;
    pending.push(snap);
  }
  pending.reverse();
  return pending;
}

// Cached integer readings can fall and recover in several steps. Only a
// sustained lower reading within the same reset cycle establishes a new
// boundary. Use observation times, not time elapsed since the last poll.
function transientDecrease(prev: { usedPct: number }, snap: QuotaSnapshotRecord) {
  return (
    snap.usedPct < prev.usedPct - 0.001 &&
    !!snap.resetsAt &&
    !isFractionalPair(prev.usedPct, snap.usedPct) &&
    snap.fetchedAt - snap.ts < HOUR_MS
  );
}

function settleWindowSnapshots(
  state: TelemetryState,
  key: string,
  now: number,
  makeId: () => string,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  options: QuotaCalibrationOptions & {
    allowCycleEndFlush?: boolean;
    ignoreEventIds?: ReadonlySet<string>;
    maxSnapshotTs?: number;
    skipInterval?: (anchorTs: number, targetTs: number, sourceId: string) => boolean;
  } = {},
): number {
  const anchors = state.calibrationAnchors;
  const anchor0 = anchors?.[key];
  const snaps = state.quotaSnapshots[key];
  if (!anchors || !anchor0 || !snaps?.length) return 0;

  const pending = collectPendingCycleSnapshots(snaps, anchor0, options.maxSnapshotTs);
  if (!pending.length) return 0;

  // Keep only the chronological prefix of pending snapshots that have NO overlapping in-flight turn
  // at each snapshot's observation timestamp `snap.ts`. A newer turn started AFTER `snap.ts`
  // never blocks settling `snap`.
  const unblocked: QuotaSnapshotRecord[] = [];
  for (const snap of pending) {
    if (hasMatchingInFlightTurn(snap, snap.ts, options.inFlight, reportsBySource)) {
      break;
    }
    unblocked.push(snap);
  }
  if (!unblocked.length) return 0;

  let added = 0;
  let anchor = anchor0;
  const latestSnap = snaps.at(-1)!;

  for (let i = 0; i < unblocked.length; i++) {
    const snap = unblocked[i]!;
    if (snap.ts <= anchor.ts) continue;
    if (!sameResetCycle(anchor, snap) || planLabelChanged(anchor.planLabel, snap.planLabel)) {
      continue;
    }

    if (snap.usedPct < anchor.usedPct - 0.001) {
      if (transientDecrease(anchor, snap)) continue;
      // Rolling window decay within the same reset cycle: re-seat anchor at lower reading.
      anchor = {
        ts: snap.ts,
        usedPct: snap.usedPct,
        resetsAt: snap.resetsAt ?? anchor.resetsAt ?? null,
        planLabel: snap.planLabel ?? anchor.planLabel ?? null,
        isExactBoundary: false,
      };
      anchors[key] = anchor;
      continue;
    }

    if (!anchor.resetsAt && snap.resetsAt) anchor.resetsAt = snap.resetsAt;
    if (!anchor.planLabel && snap.planLabel) anchor.planLabel = snap.planLabel;

    const deltaPct = snap.usedPct - anchor.usedPct;
    const isLastUnblocked = i === unblocked.length - 1;
    const fractionalCycleEnd =
      Boolean(options.allowCycleEndFlush) &&
      isLastUnblocked &&
      isFractionalPair(anchor.usedPct, snap.usedPct);
    const minDelta = fractionalCycleEnd
      ? MIN_FRACTIONAL_CYCLE_END_DELTA_PCT
      : MIN_CALIBRATION_DELTA_PCT;

    if (deltaPct < minDelta) continue;

    // When multiple deferred/replayed snapshots are queued in the same cycle, coalesce across
    // intermediate snapshots straddled by a completed long turn rather than splitting that turn
    // via linear time interpolation.
    if (
      !isLastUnblocked &&
      hasStraddlingEvent(state, snap, snap.ts, reportsBySource, options.ignoreEventIds)
    ) {
      continue;
    }

    // Tight turn-end grace window: when a turn finishes right after the latest quota reading
    // (<= 60s delivery jitter) and no newer turn started after `snap.ts`, settle at `now` so
    // the completing turn's final second is fully attributed without shifting past snapshots.
    const useTurnEndGrace =
      !options.allowCycleEndFlush &&
      isLastUnblocked &&
      snap === latestSnap &&
      now >= snap.ts &&
      now - snap.ts <= SETTLE_TURN_END_GRACE_MS &&
      !hasMatchingInFlightTurn(snap, now, options.inFlight, reportsBySource) &&
      !hasEventStartedAfter(state, snap, snap.ts, now, reportsBySource, options.ignoreEventIds);
    const windowTo = useTurnEndGrace ? now : snap.ts;

    // Cold-start unanchored integer 1% tick only measures the random residual tail (0..1%)
    // before the first integer threshold crossing. Seat the exact boundary on that 1% tick
    // when we are mid-window on integer readings; jumps >= 2% or from 0% calibrate immediately.
    const isUnanchoredResidualTick =
      !anchor.isExactBoundary &&
      anchor.usedPct > 0 &&
      isIntegerReading(anchor.usedPct) &&
      isIntegerReading(snap.usedPct) &&
      deltaPct < 2 &&
      windowTo - anchor.ts < 10 * 60_000;

    let emitted = false;
    const skipped = Boolean(options.skipInterval?.(anchor.ts, windowTo, snap.sourceId));
    if (!isUnanchoredResidualTick && !skipped) {
      emitted = emitCalibrationSample(
        state,
        key,
        anchor,
        {
          ts: windowTo,
          reportId: snap.reportId,
          sourceId: snap.sourceId,
          windowId: snap.windowId,
          planLabel: snap.planLabel ?? null,
          resetsAt: snap.resetsAt ?? null,
          usedPct: snap.usedPct,
        },
        reportsBySource,
        makeId,
        {
          ignoreEventIds: options.ignoreEventIds,
          minDeltaPct: minDelta,
        },
      );
      if (emitted) added++;
    }

    anchor = {
      ts: emitted ? windowTo : snap.ts,
      usedPct: snap.usedPct,
      resetsAt: snap.resetsAt ?? anchor.resetsAt ?? null,
      planLabel: snap.planLabel ?? anchor.planLabel ?? null,
      isExactBoundary: emitted || isUnanchoredResidualTick,
    };
    anchors[key] = anchor;
  }

  return added;
}

/**
 * Fast read-only check for whether any window currently has an unblocked deferred snapshot
 * ready to settle, avoiding unnecessary store mutations/flushes when nothing changed.
 */
export function hasSettleableCalibrations(
  state: TelemetryState,
  options: QuotaCalibrationOptions = {},
): boolean {
  const anchors = state.calibrationAnchors;
  if (!anchors) return false;
  const reportsBySource = countDistinctReportsBySource(state);

  for (const [key, anchor] of Object.entries(anchors)) {
    const snaps = state.quotaSnapshots[key];
    if (!snaps?.length) continue;
    const pending = collectPendingCycleSnapshots(snaps, anchor);
    for (const snap of pending) {
      if (hasMatchingInFlightTurn(snap, snap.ts, options.inFlight, reportsBySource)) {
        break;
      }
      if (snap.usedPct < anchor.usedPct - 0.001 && !transientDecrease(anchor, snap)) return true;
      if (snap.usedPct - anchor.usedPct >= MIN_CALIBRATION_DELTA_PCT) return true;
    }
  }
  return false;
}

/**
 * Records cached Paseo quota snapshots and runs Mode A auto-calibration whenever
 * `usedPct` increases within the same reset window (or from a verified cycle start).
 */
export function recordQuotaSnapshots(
  state: TelemetryState,
  incoming: readonly IncomingQuotaWindow[],
  now: number,
  makeId: () => string,
  options: QuotaCalibrationOptions = {},
): number {
  let addedSamples = 0;
  const anchors = (state.calibrationAnchors ??= {});

  // Ensure report counts include incoming sources so multi-account detection works on initial batch
  const reportsBySource = countDistinctReportsBySource(state);
  for (const item of incoming) {
    if (!Number.isFinite(item.usedPct) || item.usedPct < 0 || item.usedPct > 100) continue;
    const src = canonicalUsageSource(item.sourceId);
    let set = reportsBySource.get(src);
    if (!set) {
      set = new Set<string>();
      reportsBySource.set(src, set);
    }
    set.add(item.reportId);
  }

  for (const item of incoming) {
    if (!Number.isFinite(item.usedPct) || item.usedPct < 0 || item.usedPct > 100) continue;
    const key = quotaWindowKey(item.reportId, item.windowId);
    const list = (state.quotaSnapshots[key] ??= []);
    const prev = list.at(-1);

    // Deduplicate identical fetches (tolerant to microsecond resetsAt jitter),
    // but still settle any previously deferred snapshots whose blocking turns have now finished.
    if (
      prev &&
      prev.fetchedAt === item.fetchedAt &&
      Math.abs(prev.usedPct - item.usedPct) < 0.001 &&
      sameResetTimestamp(prev.resetsAt, item.resetsAt) &&
      !planLabelChanged(prev.planLabel, item.planLabel)
    ) {
      const settled = settleWindowSnapshots(state, key, now, makeId, reportsBySource, options);
      if (settled > 0) {
        addedSamples += settled;
        state.updatedAt = Math.max(state.updatedAt, now);
      }
      continue;
    }

    const effectiveTs = item.fetchedAt > 0 ? item.fetchedAt : now;
    const prevLatestObs = prev ? Math.max(prev.ts, prev.fetchedAt) : 0;
    if (prev && effectiveTs < prevLatestObs) continue;

    const record: QuotaSnapshotRecord = {
      id: makeId(),
      ts: effectiveTs,
      fetchedAt: item.fetchedAt,
      reportId: item.reportId,
      sourceId: normalizeProviderName(item.sourceId),
      sourceLabel: item.sourceLabel,
      accountLabel: item.accountLabel ?? null,
      planLabel: item.planLabel ?? null,
      windowId: item.windowId,
      windowLabel: item.windowLabel,
      shortLabel: item.shortLabel ?? null,
      durationSeconds: item.durationSeconds ?? null,
      usedPct: Math.round(item.usedPct * 1000) / 1000,
      remainingPct: Math.round(item.remainingPct * 1000) / 1000,
      resetsAt: item.resetsAt ?? null,
    };

    let anchor = anchors[key];
    if (!anchor && prev) {
      anchor = {
        ts: prev.ts,
        usedPct: prev.usedPct,
        resetsAt: prev.resetsAt ?? null,
        planLabel: prev.planLabel ?? null,
        isExactBoundary: prev.usedPct === 0,
      };
      anchors[key] = anchor;
    }

    const planChanged = Boolean(anchor && planLabelChanged(anchor.planLabel, record.planLabel));
    const isNewCycle = !anchor || !sameResetCycle(anchor, record);

    if (anchor && isNewCycle && !planChanged) {
      // Flush any unsettled snapshots from the finished previous cycle before transitioning anchors.
      addedSamples += settleWindowSnapshots(state, key, effectiveTs, makeId, reportsBySource, {
        ...options,
        allowCycleEndFlush: true,
      });
    }

    if (planChanged) {
      anchors[key] = {
        ts: effectiveTs,
        usedPct: record.usedPct,
        resetsAt: record.resetsAt,
        planLabel: record.planLabel,
        isExactBoundary: record.usedPct === 0,
      };
    } else if (isNewCycle) {
      const synthetic = syntheticCycleStartAnchor(
        state,
        reportsBySource,
        prev,
        record,
        effectiveTs,
      );
      anchors[key] = synthetic ?? {
        ts: effectiveTs,
        usedPct: record.usedPct,
        resetsAt: record.resetsAt,
        planLabel: record.planLabel,
        isExactBoundary: record.usedPct === 0,
      };
    } else if (anchor && anchor.usedPct === 0 && !anchor.resetsAt && record.resetsAt) {
      // Idle 0% window just became active: tighten anchor to the new cycle's actual start time
      // so stale idle hours don't bleed into the new cycle.
      anchor.resetsAt = record.resetsAt;
      if (record.durationSeconds && record.durationSeconds > 0) {
        const resetsMs = Date.parse(record.resetsAt);
        if (Number.isFinite(resetsMs)) {
          const cycleStartMs = resetsMs - record.durationSeconds * 1000;
          if (cycleStartMs > anchor.ts && cycleStartMs < effectiveTs) {
            anchor.ts = Math.round(cycleStartMs);
          }
        }
      }
    }

    // Store snapshot: when usedPct is unchanged in the same reset cycle, update `fetchedAt`
    // for freshness/plateau tracking while preserving `prev.ts` (when this pct level was first entered).
    if (
      prev &&
      Math.abs(prev.usedPct - record.usedPct) < 0.001 &&
      sameResetCycle(prev, record) &&
      !planLabelChanged(prev.planLabel, record.planLabel)
    ) {
      prev.fetchedAt = Math.max(prev.fetchedAt, record.fetchedAt);
      prev.planLabel = record.planLabel ?? prev.planLabel;
      prev.accountLabel = record.accountLabel ?? prev.accountLabel;
      prev.resetsAt = record.resetsAt ?? prev.resetsAt;
      prev.durationSeconds = record.durationSeconds ?? prev.durationSeconds;
      prev.shortLabel = record.shortLabel ?? prev.shortLabel;
      prev.windowLabel = record.windowLabel;
      prev.sourceLabel = record.sourceLabel;
    } else {
      list.push(record);
      if (list.length > MAX_SNAPSHOTS_PER_WINDOW) {
        list.splice(0, list.length - MAX_SNAPSHOTS_PER_WINDOW);
      }
    }

    addedSamples += settleWindowSnapshots(state, key, now, makeId, reportsBySource, options);
    state.updatedAt = Math.max(state.updatedAt, now);
  }

  return addedSamples;
}

/**
 * Settles any deferred quota calibrations once the in-flight non-step turns overlapping
 * those historical snapshots have completed.
 */
export function settleDeferredCalibrations(
  state: TelemetryState,
  now: number,
  makeId: () => string,
  options: QuotaCalibrationOptions = {},
): number {
  const anchors = state.calibrationAnchors;
  if (!anchors) return 0;
  const reportsBySource = countDistinctReportsBySource(state);
  let added = 0;

  for (const key of Object.keys(state.quotaSnapshots)) {
    if (!anchors[key]) continue;
    added += settleWindowSnapshots(state, key, now, makeId, reportsBySource, options);
  }

  if (added > 0) state.updatedAt = Math.max(state.updatedAt, now);
  return added;
}

/**
 * Migrates calibration state to `CURRENT_CALIBRATION_VERSION` (v3):
 * - From v1: repairs double-counted cumulative reported costs and rebuilds poisoned samples.
 * - From v2: replays stored quota snapshots with hourly-bucket backfill, synthetic cycle-start
 *   anchors for sparse manual-refresh cycles, and straddling-turn coalescing so previously
 *   deferred manual refreshes (e.g. Antigravity) immediately recover accurate budgets.
 */
export function migrateCalibrationState(
  state: TelemetryState,
  now: number,
  makeId: () => string = () => `cal-${Math.random().toString(36).slice(2, 10)}`,
  options: { replayCutoffTs?: number } = {},
): void {
  if (state.calibrationVersion === CURRENT_CALIBRATION_VERSION) return;

  const prevVersion = state.calibrationVersion ?? 1;
  const replayCutoffTs = options.replayCutoffTs ?? now;
  if (prevVersion >= 2) {
    // Non-destructive v2 -> v3 upgrade: preserve all existing clean v2 samples (which were
    // captured live with exact in-flight deferral and fine-grained events), and only:
    //   1) backfill sparse/manual-refresh cycles that produced 0 samples in v2 via synthetic 0%
    //      cycle-start anchors, and
    //   2) settle deferred historical snapshots stuck behind an old anchor up to `replayCutoffTs`.
    const reportsBySource = countDistinctReportsBySource(state);
    const anchors = (state.calibrationAnchors ??= {});

    for (const [winKey, snaps] of Object.entries(state.quotaSnapshots)) {
      if (!snaps.length) continue;
      const existingSamples = state.calibrationSamples[winKey] ?? [];
      const hadNoSamples = existingSamples.length === 0;

      // Group stored snapshots into reset-cycle segments.
      const segments: QuotaSnapshotRecord[][] = [];
      for (const snap of snaps) {
        const cur = segments.at(-1);
        if (
          cur &&
          sameResetCycle(cur.at(-1)!, snap) &&
          !planLabelChanged(cur[0]!.planLabel, snap.planLabel)
        ) {
          cur.push(snap);
        } else {
          segments.push([snap]);
        }
      }

      // Backfill earlier completed cycles that have no sample covering them (e.g. sparse 5h
      // manual-refresh windows like Antigravity `gemini-5h` that only got 1 snapshot per cycle).
      if (hadNoSamples && segments.length > 0) {
        const origSnaps = snaps;
        let prevCycleLast: QuotaSnapshotRecord | undefined;
        let prefixEnd = 0;

        for (let sIdx = 0; sIdx < segments.length; sIdx++) {
          const seg = segments[sIdx]!;
          prefixEnd += seg.length;
          const isFinalSeg = sIdx === segments.length - 1;
          const first = seg[0]!;
          const isPlanChangeFromPrev = Boolean(
            prevCycleLast && planLabelChanged(prevCycleLast.planLabel, first.planLabel),
          );
          const synthetic = !isPlanChangeFromPrev
            ? syntheticCycleStartAnchor(state, reportsBySource, prevCycleLast, first, first.ts)
            : null;

          anchors[winKey] = synthetic ?? {
            ts: first.ts,
            usedPct: first.usedPct,
            resetsAt: first.resetsAt ?? null,
            planLabel: first.planLabel ?? null,
            isExactBoundary: first.usedPct === 0,
          };

          state.quotaSnapshots[winKey] = origSnaps.slice(0, prefixEnd);
          const cutoff = isFinalSeg ? replayCutoffTs : seg.at(-1)!.ts;
          settleWindowSnapshots(state, winKey, cutoff, makeId, reportsBySource, {
            allowCycleEndFlush: !isFinalSeg,
            maxSnapshotTs: cutoff,
          });
          prevCycleLast = seg.at(-1)!;
        }
        state.quotaSnapshots[winKey] = origSnaps;
        continue;
      }

      // Window already has v2 samples: settle any deferred snapshots stuck behind its anchor
      // up to `replayCutoffTs` without discarding existing v2 samples.
      if (anchors[winKey]) {
        settleWindowSnapshots(state, winKey, replayCutoffTs, makeId, reportsBySource, {
          maxSnapshotTs: replayCutoffTs,
        });
      }
    }

    state.calibrationVersion = CURRENT_CALIBRATION_VERSION;
    state.updatedAt = Math.max(state.updatedAt, now);
    return;
  }

  const baselines = (state.agentBaselines ??= {});
  const suspectEventIds = new Set<string>();
  const suspectSourceRanges: { source: string; fromTs: number; toTs: number }[] = [];
  const lastReportedByAgent = new Map<string, number>();

  for (const ev of state.recentEvents) {
    if (ev.costSource !== 'reported' || ev.mode !== 'delta') continue;
    const prevCost = lastReportedByAgent.get(ev.agentId);
    const maxSingleTurn = maxPlausibleTurnCostUsd(
      {
        provider: ev.provider,
        model: ev.model,
        cacheWriteTokens: ev.cacheWriteTokens,
        uncachedInputTokens: ev.uncachedInputTokens,
        cachedInputTokens: ev.cachedInputTokens,
        outputTokens: ev.outputTokens,
      },
      state.pricingOverrides,
    );

    if (maxSingleTurn !== null && ev.costUsd > maxSingleTurn) {
      suspectEventIds.add(ev.id);
      suspectSourceRanges.push({
        source: canonicalUsageSource(ev.provider),
        fromTs: ev.ts - 45 * 60_000,
        toTs: ev.ts + 10 * 60_000,
      });
    }

    const nextMax = Math.max(prevCost ?? 0, ev.costUsd);
    lastReportedByAgent.set(ev.agentId, nextMax);

    const existingBase = baselines[ev.agentId];
    if (!existingBase || nextMax >= existingBase.lastReportedCostUsd) {
      baselines[ev.agentId] = {
        provider: ev.provider,
        model: ev.model,
        sessionId: existingBase?.sessionId ?? null,
        reportId: ev.reportId ?? existingBase?.reportId ?? null,
        lastTurnId: ev.turnId ?? existingBase?.lastTurnId ?? null,
        countedTurnId: ev.turnId ?? existingBase?.countedTurnId ?? null,
        lastRaw: existingBase?.lastRaw ?? {
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          totalCostUsd: nextMax,
          hasReportedCost: true,
        },
        lastReportedCostUsd: nextMax,
        costBaselineUnknown: false,
        updatedAt: Math.max(existingBase?.updatedAt ?? 0, ev.ts),
      };
    }
  }

  const oldSamples = state.calibrationSamples;
  const oldSnapshots = state.quotaSnapshots;
  const allSnapshotsByKey = Object.entries(oldSnapshots);

  state.calibrationSamples = {};
  state.calibrationAnchors = {};
  state.quotaSnapshots = {};

  // Pre-seed distinct report IDs across all windows so multi-account checks remain accurate during replay
  for (const [winKey, snaps] of allSnapshotsByKey) {
    if (snaps.length > 0) {
      state.quotaSnapshots[winKey] = [snaps[0]!];
    }
  }
  const reportsBySource = countDistinctReportsBySource(state);
  state.quotaSnapshots = {};

  for (const [winKey, snaps] of allSnapshotsByKey) {
    if (!snaps.length) continue;

    // Coalesce identical consecutive readings while preserving initial transition timestamps.
    const rebuiltSnaps: QuotaSnapshotRecord[] = [];
    for (const snap of snaps) {
      const prev = rebuiltSnaps.at(-1);
      if (
        prev &&
        Math.abs(prev.usedPct - snap.usedPct) < 0.001 &&
        sameResetCycle(prev, snap) &&
        !planLabelChanged(prev.planLabel, snap.planLabel)
      ) {
        prev.fetchedAt = Math.max(prev.fetchedAt, snap.fetchedAt, snap.ts);
        prev.resetsAt = snap.resetsAt ?? prev.resetsAt;
        prev.planLabel = snap.planLabel ?? prev.planLabel;
        prev.accountLabel = snap.accountLabel ?? prev.accountLabel;
      } else {
        rebuiltSnaps.push({ ...snap });
      }
    }

    const boundedSnaps = rebuiltSnaps.slice(-MAX_SNAPSHOTS_PER_WINDOW);
    state.quotaSnapshots[winKey] = boundedSnaps;

    const skipInterval =
      suspectSourceRanges.length > 0
        ? (anchorTs: number, targetTs: number, sourceId: string) => {
            const snapSource = canonicalUsageSource(sourceId);
            return suspectSourceRanges.some(
              (r) => r.source === snapSource && targetTs >= r.fromTs && anchorTs <= r.toTs,
            );
          }
        : undefined;

    // Group snapshots into reset-cycle + plan segments so we can replay each cycle cleanly
    // (including synthetic cycle starts and straddling-turn coalescing) up to `replayCutoffTs`.
    let segStart = 0;
    let prevCycleLast: QuotaSnapshotRecord | undefined;

    while (segStart < boundedSnaps.length) {
      const first = boundedSnaps[segStart]!;
      let segEnd = segStart + 1;
      while (
        segEnd < boundedSnaps.length &&
        sameResetCycle(boundedSnaps[segEnd - 1]!, boundedSnaps[segEnd]!) &&
        !planLabelChanged(first.planLabel, boundedSnaps[segEnd]!.planLabel)
      ) {
        segEnd++;
      }

      const isPlanChangeFromPrev = Boolean(
        prevCycleLast && planLabelChanged(prevCycleLast.planLabel, first.planLabel),
      );
      const isFinalSegment = segEnd >= boundedSnaps.length;

      const synthetic = !isPlanChangeFromPrev
        ? syntheticCycleStartAnchor(state, reportsBySource, prevCycleLast, first, first.ts)
        : null;

      state.calibrationAnchors[winKey] = synthetic ?? {
        ts: first.ts,
        usedPct: first.usedPct,
        resetsAt: first.resetsAt ?? null,
        planLabel: first.planLabel ?? null,
        isExactBoundary: first.usedPct === 0,
      };

      // Temporarily expose only snapshots through this segment so `settleWindowSnapshots`
      // replays this exact cycle (flushing completed cycles, and leaving recent tail snapshots
      // after `replayCutoffTs` for live `inFlight`-aware settlement upon daemon connect).
      const segmentSlice = boundedSnaps.slice(0, segEnd);
      state.quotaSnapshots[winKey] = segmentSlice;
      const segmentCutoff = isFinalSegment ? replayCutoffTs : boundedSnaps[segEnd - 1]!.ts;

      settleWindowSnapshots(state, winKey, segmentCutoff, makeId, reportsBySource, {
        allowCycleEndFlush: !isFinalSegment,
        ignoreEventIds: suspectEventIds.size > 0 ? suspectEventIds : undefined,
        maxSnapshotTs: segmentCutoff,
        skipInterval,
      });

      prevCycleLast = boundedSnaps[segEnd - 1]!;
      segStart = segEnd;
    }

    state.quotaSnapshots[winKey] = boundedSnaps;

    // For legacy v1 with no replayable transitions (no hourly or recent history), preserve clean
    // multi-point historical samples just like v1 -> v2 did.
    if (prevVersion < 2 && !(state.calibrationSamples[winKey]?.length ?? 0)) {
      const priorValid = (oldSamples[winKey] ?? []).filter(
        (s) => s.valid && s.deltaPct >= 5 && s.estimatedBudgetUsd > 0,
      );
      if (priorValid.length) state.calibrationSamples[winKey] = priorValid;
    }
  }

  state.calibrationVersion = CURRENT_CALIBRATION_VERSION;
  state.updatedAt = Math.max(state.updatedAt, now);
}

export function pruneTelemetryState(state: TelemetryState, now: number) {
  const eventCutoff = now - RECENT_EVENT_RETENTION_MS;
  if (state.recentEvents.length) {
    state.recentEvents = state.recentEvents.filter((e) => e.ts >= eventCutoff);
    if (state.recentEvents.length > MAX_RECENT_EVENTS) {
      state.recentEvents = pruneRecentEventsFairly(state.recentEvents, MAX_RECENT_EVENTS);
    }
  }

  const hourlyCutoff = now - HOURLY_BUCKET_RETENTION_MS;
  for (const [k, bucket] of Object.entries(state.hourlyBuckets)) {
    if (parseUtcHourKey(bucket.key) < hourlyCutoff) delete state.hourlyBuckets[k];
  }

  const dailyCutoff = now - DAILY_BUCKET_RETENTION_MS;
  for (const [k, bucket] of Object.entries(state.dailyBuckets)) {
    if (parseUtcDayKey(bucket.key) < dailyCutoff) delete state.dailyBuckets[k];
  }

  const snapCutoff = now - SNAPSHOT_RETENTION_MS;
  for (const [winKey, snaps] of Object.entries(state.quotaSnapshots)) {
    // Always preserve the latest snapshot even if older so UI can show last known state
    if (snaps.length <= 1) continue;
    const latest = snaps[snaps.length - 1]!;
    const kept = snaps.filter((s) => Math.max(s.ts, s.fetchedAt) >= snapCutoff);
    state.quotaSnapshots[winKey] = kept.length ? kept : [latest];
  }

  if (state.calibrationAnchors) {
    for (const winKey of Object.keys(state.calibrationAnchors)) {
      if (!state.quotaSnapshots[winKey]?.length) {
        delete state.calibrationAnchors[winKey];
      }
    }
  }

  const sampleCutoff = now - CALIBRATION_SAMPLE_RETENTION_MS;
  for (const [winKey, samples] of Object.entries(state.calibrationSamples)) {
    if (samples.length <= MIN_RETAINED_SAMPLES_PER_WINDOW) continue;
    const recent = samples.filter((s) => s.ts >= sampleCutoff);
    state.calibrationSamples[winKey] =
      recent.length >= MIN_RETAINED_SAMPLES_PER_WINDOW
        ? recent
        : samples.slice(-MIN_RETAINED_SAMPLES_PER_WINDOW);
  }

  if (state.agentBaselines) {
    const baselineCutoff = now - AGENT_BASELINE_RETENTION_MS;
    const entries = Object.entries(state.agentBaselines).filter(
      ([, rec]) => rec.updatedAt >= baselineCutoff,
    );
    if (entries.length > MAX_AGENT_BASELINES) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      entries.length = MAX_AGENT_BASELINES;
    }
    state.agentBaselines = Object.fromEntries(entries);
  }
}

function sampleRecencyWeight(
  index: number,
  count: number,
  sampleTs: number,
  newestTs: number,
): number {
  const indexWeight = 0.5 ** ((count - 1 - index) / SAMPLE_INDEX_HALFLIFE);
  const ageMs = Math.max(0, newestTs - sampleTs);
  const timeWeight = 0.5 ** (ageMs / SAMPLE_TIME_HALFLIFE_MS);
  return indexWeight * timeWeight;
}

function sampleBudget(sample: CalibrationSample) {
  return sample.deltaCostUsd / (sample.deltaPct / 100);
}

function calibrationReference(samples: readonly CalibrationSample[]) {
  const newest = samples.at(-1)?.ts ?? 0;
  // A large percentage jump is not independent confirmation. Weight by
  // recency here and by actual percentage only in the final ratio of sums.
  return weightedMedian(
    samples.map((s, i) => ({
      value: sampleBudget(s),
      weight: sampleRecencyWeight(i, samples.length, s.ts, newest),
    })),
  );
}

function pricedSample(s: CalibrationSample) {
  return s.rejectReason !== 'zero_cost' && s.deltaCostUsd > 0.0001 && s.deltaPct > 0;
}

function confirmsBudgetChange(
  tail: readonly CalibrationSample[],
  reference: number | null,
  previous: CalibrationSample | undefined,
) {
  if (tail.length !== 3 || !tail.every(pricedSample)) return false;
  // Older collectors recorded rebounds as separate, often nearly identical,
  // rejected samples. Within one cycle a real series of ticks shares boundaries.
  if (tail.some((s) => !s.valid)) {
    for (let i = 0; i < tail.length; i++) {
      const prev = i ? tail[i - 1] : previous;
      if (!prev) continue;
      const curr = tail[i]!;
      if (
        curr.fromTs < prev.ts ||
        (sameResetTimestamp(prev.resetsAt, curr.resetsAt) && curr.fromTs !== prev.ts)
      )
        return false;
    }
  }
  const ratios = tail.map(sampleBudget);
  const low = Math.min(...ratios);
  const high = Math.max(...ratios);
  const median = rawMedian(ratios)!;
  const deltaPct = tail.reduce((sum, s) => sum + s.deltaPct, 0);
  if (reference === null) {
    // A legacy history may have rolled off every trusted point.
    return tail.every((s) => !s.valid) && deltaPct >= 5 && high <= low * 1.8;
  }
  const extreme = high <= low * 2.5 && (low > reference * 4 || high < reference / 4);
  const moderate =
    deltaPct >= 5 &&
    high <= low * 1.8 &&
    ((median >= reference * 1.8 && low >= reference * 1.5) ||
      (median <= reference / 1.8 && high <= reference / 1.5));
  return extreme || moderate;
}

function selectCalibrationSamples(
  samples: readonly CalibrationSample[],
  currentPlanLabel: string | null | undefined,
) {
  const scoped = samples.filter((s) => !planLabelChanged(s.planLabel, currentPlanLabel));
  let active: CalibrationSample[] = [];
  let rejectedExternalCount = 0;
  // Scan in time order so a confirmed change remains in effect after its
  // first three samples leave the tail. Rejected spikes never vote for the
  // reference that decides whether to accept them.
  for (let i = 0; i < scoped.length; i++) {
    const sample = scoped[i]!;
    if (!pricedSample(sample)) {
      if (sample.rejectReason === 'external_usage') rejectedExternalCount++;
      continue;
    }
    const tail = scoped.slice(i, i + 3);
    if (confirmsBudgetChange(tail, calibrationReference(active), scoped[i - 1])) {
      active = tail;
      rejectedExternalCount = 0;
      i += 2;
    } else if (sample.valid) {
      active.push(sample);
      if (active.length > 30) active.shift();
    } else if (sample.rejectReason === 'external_usage') {
      rejectedExternalCount++;
    }
  }

  const ref = calibrationReference(active);
  const inliers = active.filter((s) => {
    if (active.length < 3 || ref === null) return true;
    const ratio = sampleBudget(s);
    if (ratio < ref / 4) rejectedExternalCount++;
    return ratio >= ref / 4 && ratio <= ref * 4;
  });
  return { inliers, reference: calibrationReference(inliers), rejectedExternalCount };
}

function evaluateWindowSamples(
  samples: readonly CalibrationSample[],
  currentPlanLabel: string | null | undefined,
): {
  estimatedBudgetUsd: number | null;
  confidence: CalibratedWindowCard['confidence'];
  inlierCount: number;
  rejectedExternalCount: number;
  lastCalibratedAt: number | null;
} {
  const { inliers, rejectedExternalCount } = selectCalibrationSamples(samples, currentPlanLabel);
  if (!inliers.length) {
    return {
      estimatedBudgetUsd: null,
      confidence: 'none',
      inlierCount: 0,
      rejectedExternalCount,
      lastCalibratedAt: null,
    };
  }

  // Telescoping dual-recency (sample index + elapsed wall time) weighted ratio of sums:
  // cancels intermediate quantization errors while smoothly adapting to dynamic quota changes.
  let weightedCost = 0;
  let weightedPctFraction = 0;
  let totalDeltaPct = 0;
  const n = inliers.length;
  const newestInlierTs = inliers[n - 1]!.ts;
  for (let i = 0; i < n; i++) {
    const s = inliers[i]!;
    const recencyWeight = sampleRecencyWeight(i, n, s.ts, newestInlierTs);
    weightedCost += recencyWeight * s.deltaCostUsd;
    weightedPctFraction += recencyWeight * (s.deltaPct / 100);
    totalDeltaPct += s.deltaPct;
  }

  const estimatedBudgetUsd =
    weightedPctFraction > 0 ? roundUsd(weightedCost / weightedPctFraction) : null;

  const confidence: CalibratedWindowCard['confidence'] =
    (n >= 8 && totalDeltaPct >= 15) || (n >= 3 && totalDeltaPct >= 50)
      ? 'high'
      : (n >= 3 && totalDeltaPct >= 6) || (n >= 2 && totalDeltaPct >= 25)
        ? 'medium'
        : 'low';

  return {
    estimatedBudgetUsd,
    confidence,
    inlierCount: n,
    rejectedExternalCount,
    lastCalibratedAt: inliers[n - 1]!.ts,
  };
}

interface IntervalModelUsage {
  provider: string;
  model: string;
  tokens: number;
  costUsd: number;
  unpricedTokens: number;
  partialCost: boolean;
}

function collectIntervalUsage(
  state: TelemetryState,
  window: { reportId: string; sourceId: string; windowId: string },
  fromMs: number,
  toMs: number,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
  options: {
    inclusiveStart?: boolean;
    ignoreEventIds?: ReadonlySet<string>;
  } = {},
): {
  totalCostUsd: number;
  totalTokens: number;
  pricedTokens: number;
  unpricedTokens: number;
  partialCost: boolean;
  usedHourlyBackfill: boolean;
  byModel: Map<string, IntervalModelUsage>;
} {
  const { inclusiveStart = true, ignoreEventIds } = options;
  const byModel = new Map<string, IntervalModelUsage>();
  if (toMs <= fromMs) {
    return {
      totalCostUsd: 0,
      totalTokens: 0,
      pricedTokens: 0,
      unpricedTokens: 0,
      partialCost: false,
      usedHourlyBackfill: false,
      byModel,
    };
  }

  let totalCostUsd = 0;
  let totalTokens = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;

  let partialCost = false;
  const addModelUsage = (
    provider: string,
    model: string,
    tokens: number,
    costUsd: number,
    unpriced: number,
    partial: boolean,
  ) => {
    if (tokens <= 0 && costUsd <= 0) return;
    totalCostUsd += costUsd;
    totalTokens += tokens;
    unpricedTokens += unpriced;
    pricedTokens += Math.max(0, tokens - unpriced);
    model = normalizeModelName(model, provider);
    const mk = `${provider}::${model}`;
    const agg = byModel.get(mk) ?? {
      provider,
      model,
      tokens: 0,
      costUsd: 0,
      unpricedTokens: 0,
      partialCost: false,
    };
    agg.partialCost ||= partial;
    partialCost ||= partial;
    agg.unpricedTokens += unpriced;
    agg.tokens += tokens;
    agg.costUsd += costUsd;
    byModel.set(mk, agg);
  };

  // Scope eviction detection to this window's canonical provider so fair per-provider retention
  // never hides evicted history for another provider.
  const windowSrc = canonicalUsageSource(window.sourceId);
  let oldestProviderRecentTs = Infinity;
  for (const ev of state.recentEvents) {
    if (canonicalUsageSource(ev.provider) === windowSrc && ev.ts < oldestProviderRecentTs) {
      oldestProviderRecentTs = ev.ts;
    }
  }
  const oldestRecentHourStart = Number.isFinite(oldestProviderRecentTs)
    ? Math.floor(oldestProviderRecentTs / HOUR_MS) * HOUR_MS
    : Infinity;
  const distinctForSource = reportsBySource.get(windowSrc);
  const singleAccount = !distinctForSource || distinctForSource.size <= 1;
  let usedHourlyBackfill = false;
  if (singleAccount && oldestProviderRecentTs > fromMs) {
    // The oldest retained hour can be partially evicted. Subtract *all*
    // retained events in it, even those after toMs or excluded from replay.
    // Those events have their own exact timing in the loop below.
    const retained: Record<string, UsageBucket> = {};
    if (Number.isFinite(oldestRecentHourStart) && oldestRecentHourStart < toMs) {
      const hourKey = utcHourKey(oldestRecentHourStart);
      for (const ev of state.recentEvents) {
        if (ev.ts < oldestRecentHourStart || ev.ts >= oldestRecentHourStart + HOUR_MS) continue;
        if (canonicalUsageSource(ev.provider) === windowSrc)
          addToBucket(retained, hourKey, ev, false);
      }
    }
    for (const [key, bucket] of Object.entries(state.hourlyBuckets)) {
      if (canonicalUsageSource(bucket.provider) !== windowSrc) continue;
      const hourStart = parseUtcHourKey(bucket.key);
      if (hourStart <= 0 || hourStart >= toMs || hourStart >= oldestProviderRecentTs) continue;
      const end = Math.min(hourStart + HOUR_MS, oldestProviderRecentTs);
      if (end <= fromMs) continue;
      const known = retained[key];
      if (known && known.events >= bucket.events) continue;
      if (!matchesWindowScope(window.sourceId, window.windowId, bucket.provider, bucket.model))
        continue;
      // Only the missing prefix has unknown timing. Never smear that spend
      // into later intervals or count the event at toMs twice.
      const overlap = Math.min(end, toMs) - Math.max(hourStart, fromMs);
      const frac = overlap / (end - hourStart);
      usedHourlyBackfill = true;
      const tokens = Math.max(0, tokenCount(bucket) - (known ? tokenCount(known) : 0));
      const costUsd = Math.max(0, bucket.costUsd - (known?.costUsd ?? 0));
      const unpriced = Math.max(0, (bucket.unpricedTokens ?? 0) - (known?.unpricedTokens ?? 0));
      addModelUsage(
        bucket.provider,
        bucket.model,
        Math.round(tokens * frac),
        costUsd * frac,
        Math.round(unpriced * frac),
        partialEstimate(bucket),
      );
    }
  }

  for (const ev of state.recentEvents) {
    if (ignoreEventIds?.has(ev.id)) continue;
    const frac =
      ev.startedAt !== undefined && ev.startedAt < ev.ts
        ? eventContributionInWindow(ev, fromMs, toMs)
        : (inclusiveStart ? ev.ts >= fromMs : ev.ts > fromMs) && ev.ts <= toMs
          ? 1
          : 0;
    if (frac <= 0) continue;
    if (!matchesWindowScope(window.sourceId, window.windowId, ev.provider, ev.model)) continue;
    if (!matchesAccountScope(window.reportId, window.sourceId, ev.reportId, reportsBySource))
      continue;
    // A provider bill already includes writes. A token-only estimate
    // without them is a lower bound and cannot calibrate an allowance.
    const evTokens = tokenCount(ev);
    const evUnpriced = ev.costSource === 'unpriced' ? Math.round(evTokens * frac) : 0;
    addModelUsage(
      ev.provider,
      ev.model,
      Math.round(evTokens * frac),
      ev.costUsd * frac,
      evUnpriced,
      partialEstimate(ev),
    );
  }

  return {
    totalCostUsd: roundUsd(totalCostUsd),
    totalTokens,
    pricedTokens,
    unpricedTokens,
    partialCost,
    usedHourlyBackfill,
    byModel,
  };
}

function aggregateWindowUsage(
  state: TelemetryState,
  window: { reportId: string; sourceId: string; windowId: string },
  fromMs: number,
  toMs: number,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
) {
  return collectIntervalUsage(state, window, fromMs, toMs, reportsBySource, {
    inclusiveStart: true,
  });
}

function extractCycleSnapshots(
  snaps: readonly QuotaSnapshotRecord[],
  latest: QuotaSnapshotRecord,
): QuotaSnapshotRecord[] {
  const out: QuotaSnapshotRecord[] = [latest];
  for (let i = snaps.length - 2; i >= 0; i--) {
    const candidate = snaps[i]!;
    const next = out[out.length - 1]!;
    if (
      sameResetCycle(candidate, next) &&
      !planLabelChanged(candidate.planLabel, latest.planLabel)
    ) {
      out.push(candidate);
    } else {
      break;
    }
  }
  out.reverse();
  // A temporary low at the lookback boundary would turn its recovery into
  // a fictitious burst. Always keep the latest official reading for display.
  const trend: QuotaSnapshotRecord[] = [];
  for (const snap of out) {
    const prev = trend.at(-1);
    if (!prev || snap === latest || !transientDecrease(prev, snap)) trend.push(snap);
  }
  return trend;
}

function interpolateCyclePctAt(
  cycleSnaps: readonly QuotaSnapshotRecord[],
  windowStartMs: number,
  targetMs: number,
): number {
  if (!cycleSnaps.length || targetMs <= windowStartMs) return 0;
  const first = cycleSnaps[0]!;
  if (targetMs <= first.ts) {
    const span = first.ts - windowStartMs;
    return span > 0
      ? first.usedPct * Math.max(0, (targetMs - windowStartMs) / span)
      : first.usedPct;
  }

  for (let i = 0; i < cycleSnaps.length; i++) {
    const curr = cycleSnaps[i]!;
    const plateauEnd = Math.max(curr.ts, curr.fetchedAt);
    if (targetMs >= curr.ts && targetMs <= plateauEnd) {
      return curr.usedPct;
    }
    const next = cycleSnaps[i + 1];
    if (!next) return curr.usedPct;
    if (targetMs > plateauEnd && targetMs < next.ts) {
      const gap = next.ts - plateauEnd;
      const t = gap > 0 ? (targetMs - plateauEnd) / gap : 1;
      return curr.usedPct + t * (next.usedPct - curr.usedPct);
    }
  }

  return cycleSnaps[cycleSnaps.length - 1]!.usedPct;
}

export function buildQuotaCards(
  state: TelemetryState,
  now: number,
  options: QuotaCalibrationOptions & { model?: string } = {},
): CalibratedWindowCard[] {
  const cards: CalibratedWindowCard[] = [];
  const reportsBySource = countDistinctReportsBySource(state);

  for (const [winKey, snaps] of Object.entries(state.quotaSnapshots)) {
    const latest = snaps.at(-1);
    if (!latest) continue;

    const samples = state.calibrationSamples[winKey] ?? [];
    const evalResult = evaluateWindowSamples(samples, latest.planLabel);
    let { estimatedBudgetUsd, confidence, inlierCount, rejectedExternalCount, lastCalibratedAt } =
      evalResult;

    // Cold-start provisional estimate for high-precision fractional quota windows (e.g. Antigravity)
    // when no committed >= 1% calibration sample exists yet, using the latest unblocked in-cycle
    // snapshot with >= 0.25% delta and exact local usage.
    if (estimatedBudgetUsd === null) {
      const anchor = state.calibrationAnchors?.[winKey];
      if (
        anchor &&
        sameResetCycle(anchor, latest) &&
        !planLabelChanged(anchor.planLabel, latest.planLabel)
      ) {
        const pending = collectPendingCycleSnapshots(snaps, anchor);
        let latestUnblocked: QuotaSnapshotRecord | null = null;
        for (const snap of pending) {
          if (hasMatchingInFlightTurn(snap, snap.ts, options.inFlight, reportsBySource)) {
            break;
          }
          latestUnblocked = snap;
        }
        if (
          latestUnblocked &&
          isFractionalPair(anchor.usedPct, latestUnblocked.usedPct) &&
          latestUnblocked.usedPct - anchor.usedPct >= MIN_FRACTIONAL_PROVISIONAL_DELTA_PCT
        ) {
          const deltaPct = latestUnblocked.usedPct - anchor.usedPct;
          const provisional = collectIntervalUsage(
            state,
            latestUnblocked,
            anchor.ts,
            latestUnblocked.ts,
            reportsBySource,
            { inclusiveStart: false },
          );
          const totalProvTokens = provisional.pricedTokens + provisional.unpricedTokens;
          const mostlyPriced =
            provisional.unpricedTokens === 0 ||
            (totalProvTokens > 0 && provisional.unpricedTokens / totalProvTokens <= 0.05);
          if (
            !provisional.partialCost &&
            !provisional.usedHourlyBackfill &&
            provisional.totalCostUsd > 0.0001 &&
            mostlyPriced
          ) {
            estimatedBudgetUsd = roundUsd(provisional.totalCostUsd / (deltaPct / 100));
            confidence = 'low';
            inlierCount = 1;
            lastCalibratedAt = latestUnblocked.ts;
          }
        }
      }
    }

    const inferredDurationMs =
      (latest.durationSeconds ?? inferWindowDurationSeconds(latest.windowId, latest.windowLabel)) *
      1000;
    const resetsMs = latest.resetsAt ? Date.parse(latest.resetsAt) : NaN;
    const hasFiniteReset = Number.isFinite(resetsMs);
    const durationMs =
      hasFiniteReset && resetsMs > now
        ? Math.max(inferredDurationMs, resetsMs - now)
        : inferredDurationMs;
    const hasValidReset = hasFiniteReset && resetsMs > now - durationMs;
    const windowStartMs = hasFiniteReset ? resetsMs - durationMs : now - durationMs;
    const effectiveEndMs = hasFiniteReset && resetsMs <= now ? resetsMs : now;

    // Aggregate local Paseo usage inside this active quota window (with 45-day hourly bucket backfill)
    const windowUsage = aggregateWindowUsage(
      state,
      latest,
      windowStartMs,
      effectiveEndMs,
      reportsBySource,
    );
    // The provider allowance and its calibration always cover the full window.
    // Only filter the local contributions, before ranking and truncating.
    const local = [...windowUsage.byModel.values()].filter(
      (m) => !options.model || m.model === normalizeModelName(options.model, m.provider),
    );
    const windowLocalCostUsd = roundUsd(local.reduce((n, m) => n + m.costUsd, 0));
    const windowLocalTokens = local.reduce((n, m) => n + m.tokens, 0);

    const modelShares: ModelQuotaShare[] = local
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens)
      .slice(0, 8)
      .map((m) => ({
        provider: m.provider,
        model: m.model,
        tokens: m.tokens,
        costUsd: roundUsd(m.costUsd),
        unpricedTokens: m.unpricedTokens,
        partialCost: m.partialCost,
        estimatedQuotaPct:
          !m.partialCost && !m.unpricedTokens && estimatedBudgetUsd && estimatedBudgetUsd > 0
            ? Math.round((m.costUsd / estimatedBudgetUsd) * 1000) / 10
            : null,
      }));

    // Time-align burn rate and drift against the actual observation timestamp of `latest.usedPct`
    const latestObsMs = Math.min(
      effectiveEndMs,
      Math.max(windowStartMs, latest.ts, latest.fetchedAt),
    );
    const cycleSnaps = extractCycleSnapshots(snaps, latest);
    const horizonMs =
      durationMs > 24 * HOUR_MS
        ? 24 * HOUR_MS
        : Math.min(durationMs, Math.max(2 * HOUR_MS, durationMs * 0.5));
    const elapsedAtObsMs = Math.max(0, latestObsMs - windowStartMs);
    const elapsedAtObsHours = elapsedAtObsMs / HOUR_MS;

    let burnRateUsdPerHour: number | null = null;
    let burnRatePctPerHour: number | null = null;
    let acutePctPerHour = 0;

    if (elapsedAtObsHours >= 0.25 && latest.usedPct > 0) {
      const lookbackStartMs = Math.max(windowStartMs, latestObsMs - horizonMs);
      const lookbackHours = (latestObsMs - lookbackStartMs) / HOUR_MS;
      const firstSnapTs = cycleSnaps[0]!.ts;
      const observedSpanMs = Math.max(0, latestObsMs - firstSnapTs);
      const cycleAvgPctRate = latest.usedPct / elapsedAtObsHours;

      let rawPctRate = cycleAvgPctRate;
      if (lookbackStartMs > windowStartMs && lookbackHours >= 0.25) {
        if (firstSnapTs <= lookbackStartMs) {
          const pctAtStart = interpolateCyclePctAt(cycleSnaps, windowStartMs, lookbackStartMs);
          rawPctRate = Math.max(0, latest.usedPct - pctAtStart) / lookbackHours;
        } else if (observedSpanMs >= 0.5 * HOUR_MS) {
          const observedHours = observedSpanMs / HOUR_MS;
          const observedPctRate =
            Math.max(0, latest.usedPct - cycleSnaps[0]!.usedPct) / observedHours;
          const blend = Math.min(1, observedSpanMs / horizonMs);
          rawPctRate = blend * observedPctRate + (1 - blend) * cycleAvgPctRate;
        }
      }

      // If snapshot is stale (>1h old) with $0 local activity since then, decay rate over elapsed time to `effectiveEndMs`
      const staleGapMs = Math.max(0, effectiveEndMs - latestObsMs);
      if (staleGapMs > HOUR_MS && rawPctRate > 0) {
        const postObsUsage = aggregateWindowUsage(
          state,
          latest,
          latestObsMs + 1,
          effectiveEndMs,
          reportsBySource,
        );
        if (postObsUsage.totalTokens === 0 && postObsUsage.totalCostUsd === 0) {
          const decayDenom = Math.max(horizonMs, staleGapMs + Math.min(horizonMs, elapsedAtObsMs));
          rawPctRate *= Math.max(0, 1 - staleGapMs / decayDenom);
        }
      }

      // Acute short-term burst detector (last 1h): ensures fast intra-day exhaustion (<4h away) is never masked on weekly windows
      const burstStartMs = Math.max(windowStartMs, latestObsMs - HOUR_MS);
      const burstHours = (latestObsMs - burstStartMs) / HOUR_MS;
      if (
        burstHours >= 0.25 &&
        firstSnapTs <= burstStartMs &&
        effectiveEndMs - latestObsMs <= 30 * 60_000
      ) {
        const pctAtBurstStart = interpolateCyclePctAt(cycleSnaps, windowStartMs, burstStartMs);
        acutePctPerHour = Math.max(0, latest.usedPct - pctAtBurstStart) / burstHours;
      }

      burnRatePctPerHour = Math.round(rawPctRate * 100) / 100;

      const rateWindowStartMs = firstSnapTs <= lookbackStartMs ? lookbackStartMs : windowStartMs;
      const rateWindowHours = (latestObsMs - rateWindowStartMs) / HOUR_MS;
      if (rateWindowHours >= 0.25) {
        const rateUsage =
          rateWindowStartMs === windowStartMs && latestObsMs === effectiveEndMs
            ? windowUsage
            : aggregateWindowUsage(state, latest, rateWindowStartMs, latestObsMs, reportsBySource);
        if (!rateUsage.partialCost && !rateUsage.unpricedTokens && rateUsage.totalCostUsd > 0) {
          burnRateUsdPerHour = Math.round((rateUsage.totalCostUsd / rateWindowHours) * 1000) / 1000;
        }
      }
    }

    let etaToLimitMs: number | null = null;
    let projectedPctAtReset: number | null = null;
    const effectiveEtaRate =
      acutePctPerHour > (burnRatePctPerHour ?? 0) &&
      latest.remainingPct > 0 &&
      latest.remainingPct / acutePctPerHour <= 4
        ? acutePctPerHour
        : burnRatePctPerHour;

    if (effectiveEtaRate && effectiveEtaRate > 0.05) {
      if (latest.remainingPct > 0) {
        etaToLimitMs = Math.round((latest.remainingPct / effectiveEtaRate) * HOUR_MS);
      } else {
        etaToLimitMs = 0;
      }
    }
    if (burnRatePctPerHour && burnRatePctPerHour > 0.05 && hasValidReset && resetsMs > now) {
      const remainingHours = (resetsMs - now) / HOUR_MS;
      projectedPctAtReset =
        Math.round((latest.usedPct + burnRatePctPerHour * remainingHours) * 10) / 10;
    }

    const estimatedRemainingUsd =
      estimatedBudgetUsd !== null
        ? roundUsd(estimatedBudgetUsd * (latest.remainingPct / 100))
        : null;

    // External drift detection: compare official `latest.usedPct` at `latestObsMs` against
    // local Paseo usage up to `latestObsMs` (never penalizing unpriced local models or post-snapshot local turns).
    let externalDriftDetected = false;
    const obsUsage =
      Math.abs(effectiveEndMs - latestObsMs) <= 60_000
        ? windowUsage
        : aggregateWindowUsage(
            state,
            latest,
            windowStartMs,
            Math.min(effectiveEndMs, latestObsMs + 60_000),
            reportsBySource,
          );
    const hasSignificantUnpriced =
      obsUsage.unpricedTokens > 0 &&
      (obsUsage.totalCostUsd === 0 ||
        obsUsage.unpricedTokens / Math.max(1, obsUsage.totalTokens) > 0.1);

    if (
      !obsUsage.partialCost &&
      !hasSignificantUnpriced &&
      latest.usedPct >= 10 &&
      !hasMatchingInFlightTurn(latest, latestObsMs, options.inFlight, reportsBySource)
    ) {
      let preTrackingBaselinePct = 0;
      const firstCycleSnap = cycleSnaps[0]!;
      if (firstCycleSnap.ts > windowStartMs && firstCycleSnap.usedPct > 0) {
        const preFirstSnapUsage = aggregateWindowUsage(
          state,
          latest,
          windowStartMs,
          firstCycleSnap.ts,
          reportsBySource,
        );
        if (preFirstSnapUsage.totalTokens === 0 && preFirstSnapUsage.totalCostUsd === 0) {
          preTrackingBaselinePct = firstCycleSnap.usedPct;
        }
      }
      const trackedOfficialPct = Math.max(0, latest.usedPct - preTrackingBaselinePct);

      if (estimatedBudgetUsd && estimatedBudgetUsd > 0) {
        const localImpliedPct = (obsUsage.totalCostUsd / estimatedBudgetUsd) * 100;
        if (trackedOfficialPct - localImpliedPct >= 15) {
          externalDriftDetected = true;
        }
      } else if (inlierCount === 0) {
        const currentCycleExternalRejects = samples.filter(
          (s) =>
            !s.valid &&
            s.rejectReason === 'external_usage' &&
            sameResetCycle({ usedPct: 0, resetsAt: s.resetsAt }, latest) &&
            !planLabelChanged(s.planLabel, latest.planLabel),
        ).length;
        if (currentCycleExternalRejects >= 2) {
          externalDriftDetected = true;
        }
      }
    }

    cards.push({
      windowKey: winKey,
      reportId: latest.reportId,
      sourceId: latest.sourceId,
      sourceLabel: latest.sourceLabel,
      accountLabel: latest.accountLabel ?? null,
      planLabel: latest.planLabel ?? null,
      windowId: latest.windowId,
      windowLabel: latest.windowLabel,
      shortLabel: latest.shortLabel ?? null,
      durationSeconds: latest.durationSeconds ?? null,
      usedPct: latest.usedPct,
      remainingPct: latest.remainingPct,
      resetsAt: latest.resetsAt ?? null,
      fetchedAt: latest.fetchedAt,
      estimatedBudgetUsd,
      estimatedRemainingUsd,
      confidence,
      sampleCount: inlierCount,
      rejectedExternalCount,
      lastCalibratedAt,
      windowStartMs,
      windowLocalCostUsd,
      windowPartialCost: local.some((m) => m.partialCost),
      windowUnpricedTokens: local.reduce((n, m) => n + m.unpricedTokens, 0),
      windowLocalTokens,
      burnRateUsdPerHour,
      burnRatePctPerHour,
      etaToLimitMs,
      projectedPctAtReset,
      externalDriftDetected,
      modelShares,
    });
  }

  return cards.sort((a, b) => {
    if (a.sourceLabel !== b.sourceLabel) return a.sourceLabel.localeCompare(b.sourceLabel);
    const durA = a.durationSeconds ?? Number.MAX_SAFE_INTEGER;
    const durB = b.durationSeconds ?? Number.MAX_SAFE_INTEGER;
    if (durA !== durB) return durA - durB;
    return a.windowLabel.localeCompare(b.windowLabel);
  });
}

function inferWindowDurationSeconds(windowId: string, windowLabel = ''): number {
  const combined = `${windowId} ${windowLabel}`.toLowerCase();
  const explicitSeconds = /(?:^|:)(\d+)s$/.exec(windowId.trim().toLowerCase());
  if (explicitSeconds) {
    const secs = Number(explicitSeconds[1]);
    if (Number.isFinite(secs) && secs > 0) return secs;
  }
  if (
    combined.includes('5h') ||
    combined.includes('5 hours') ||
    combined.includes('5-hour') ||
    combined.includes('five_hour') ||
    combined.includes('session')
  ) {
    return 18_000;
  }
  if (combined.includes('week')) return 604_800;
  if (combined.includes('day') || combined.includes('daily') || combined.includes('24h'))
    return 86_400;
  if (combined.includes('month')) return 2_592_000;
  const hoursMatch = /\b(\d+)[- ]?h(?:ours?)?\b/.exec(combined);
  if (hoursMatch) {
    const hours = Number(hoursMatch[1]);
    if (Number.isFinite(hours) && hours > 0) return hours * 3600;
  }
  return 18_000;
}

function localParts(utcMs: number, tzOffsetMinutes: number) {
  const shifted = new Date(utcMs - tzOffsetMinutes * 60_000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(), // 0-11
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    dow: shifted.getUTCDay(), // 0=Sun..6=Sat
  };
}

function localToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  tzOffsetMinutes: number,
): number {
  return Date.UTC(year, month, day, hour, 0, 0, 0) + tzOffsetMinutes * 60_000;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

interface RangeSpec {
  rangeStartMs: number;
  rangeEndMs: number;
  rangeLabel: string;
  granularity: 'hour' | 'day';
  slots: { key: string; label: string; startMs: number; endMs: number }[];
}

function computeRange(
  period: UsagePeriod,
  offset: number,
  now: number,
  tzOffsetMinutes: number,
): RangeSpec {
  const p = localParts(now, tzOffsetMinutes);

  if (period === 'day') {
    const startMs = localToUtc(p.year, p.month, p.day + offset, 0, tzOffsetMinutes);
    const endMs = localToUtc(p.year, p.month, p.day + offset + 1, 0, tzOffsetMinutes);
    const sp = localParts(startMs, tzOffsetMinutes);
    const rangeLabel = `${sp.year}-${pad2(sp.month + 1)}-${pad2(sp.day)}`;
    const slots: RangeSpec['slots'] = [];
    for (let h = 0; h < 24; h++) {
      const s = localToUtc(sp.year, sp.month, sp.day, h, tzOffsetMinutes);
      const e = s + HOUR_MS;
      slots.push({
        key: `${rangeLabel}T${pad2(h)}`,
        label: `${pad2(h)}:00`,
        startMs: s,
        endMs: e,
      });
    }
    return { rangeStartMs: startMs, rangeEndMs: endMs, rangeLabel, granularity: 'hour', slots };
  }

  if (period === 'week') {
    // Monday-based calendar week
    const daysSinceMonday = (p.dow + 6) % 7;
    const mondayDay = p.day - daysSinceMonday + offset * 7;
    const startMs = localToUtc(p.year, p.month, mondayDay, 0, tzOffsetMinutes);
    const endMs = localToUtc(p.year, p.month, mondayDay + 7, 0, tzOffsetMinutes);
    const sp = localParts(startMs, tzOffsetMinutes);
    const ep = localParts(endMs - 1, tzOffsetMinutes);
    const rangeLabel = `${sp.year}-${pad2(sp.month + 1)}-${pad2(sp.day)} ~ ${pad2(ep.month + 1)}-${pad2(ep.day)}`;
    const slots: RangeSpec['slots'] = [];
    for (let i = 0; i < 7; i++) {
      const s = localToUtc(sp.year, sp.month, sp.day + i, 0, tzOffsetMinutes);
      const e = localToUtc(sp.year, sp.month, sp.day + i + 1, 0, tzOffsetMinutes);
      const dp = localParts(s, tzOffsetMinutes);
      const key = `${dp.year}-${pad2(dp.month + 1)}-${pad2(dp.day)}`;
      slots.push({
        key,
        label: `${pad2(dp.month + 1)}/${pad2(dp.day)}`,
        startMs: s,
        endMs: e,
      });
    }
    return { rangeStartMs: startMs, rangeEndMs: endMs, rangeLabel, granularity: 'day', slots };
  }

  // Month (calendar month)
  const target = new Date(Date.UTC(p.year, p.month + offset, 1));
  const year = target.getUTCFullYear();
  const month = target.getUTCMonth();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const startMs = localToUtc(year, month, 1, 0, tzOffsetMinutes);
  const endMs = localToUtc(year, month + 1, 1, 0, tzOffsetMinutes);
  const rangeLabel = `${year}-${pad2(month + 1)}`;
  const slots: RangeSpec['slots'] = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const s = localToUtc(year, month, d, 0, tzOffsetMinutes);
    const e = localToUtc(year, month, d + 1, 0, tzOffsetMinutes);
    slots.push({
      key: `${year}-${pad2(month + 1)}-${pad2(d)}`,
      label: `${pad2(d)}`,
      startMs: s,
      endMs: e,
    });
  }
  return { rangeStartMs: startMs, rangeEndMs: endMs, rangeLabel, granularity: 'day', slots };
}

export function buildUsageDashboard(
  state: TelemetryState,
  query: {
    connected: boolean;
    period: UsagePeriod;
    offset?: number;
    provider?: string;
    model?: string;
    tzOffsetMinutes?: number;
  },
  now: number,
  options: QuotaCalibrationOptions = {},
): UsageDashboardOutput {
  const offset = Math.max(-24, Math.min(0, Math.trunc(query.offset ?? 0)));
  const tzOffsetMinutes = Math.max(-840, Math.min(840, Math.trunc(query.tzOffsetMinutes ?? 0)));
  const filterProvider = query.provider ? normalizeProviderName(query.provider) : '';
  const filterModel = query.model?.trim() ?? '';

  const range = computeRange(query.period, offset, now, tzOffsetMinutes);

  // Collect all known providers & models across all stored daily buckets
  const providerSet = new Set<string>();
  const modelSet = new Set<string>();
  const modelSources = new Set<string>();
  let trackingSinceMs: number | null = null;

  for (const b of Object.values(state.dailyBuckets)) {
    providerSet.add(b.provider);
    if (!filterProvider || b.provider === filterProvider) {
      const model = normalizeModelName(b.model, b.provider);
      modelSet.add(model);
      if (filterModel && model === normalizeModelName(filterModel, b.provider))
        modelSources.add(canonicalUsageSource(b.provider));
    }
    const dayStart = parseUtcDayKey(b.key);
    if (dayStart > 0 && (trackingSinceMs === null || dayStart < trackingSinceMs)) {
      trackingSinceMs = dayStart;
    }
  }
  for (const ev of state.recentEvents) {
    if (trackingSinceMs === null || ev.ts < trackingSinceMs) {
      trackingSinceMs = ev.ts;
    }
  }

  // Decide canonical source: hourly buckets when the range is within hourly retention, else daily
  const hourlyCutoff = now - HOURLY_BUCKET_RETENTION_MS + HOUR_MS;
  const useHourly =
    range.rangeStartMs >= hourlyCutoff && Object.keys(state.hourlyBuckets).length > 0;
  const sourceBuckets = useHourly
    ? Object.values(state.hourlyBuckets).map((b) => ({
        bucket: b,
        ts: parseUtcHourKey(b.key) + 1000,
      }))
    : Object.values(state.dailyBuckets).map((b) => ({
        bucket: b,
        // Place UTC day midpoint for older historical days (>45d)
        ts: parseUtcDayKey(b.key) + 12 * HOUR_MS,
      }));

  const seriesMap = new Map<string, UsageSeriesPoint>();
  for (const slot of range.slots) {
    seriesMap.set(slot.key, {
      key: slot.key,
      label: slot.label,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      turns: 0,
      byProvider: {},
    });
  }

  const totals = () => ({
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    incompleteCache: false,
    partialCost: false,
    outputTokens: 0,
    costUsd: 0,
    reportedCostUsd: 0,
    turns: 0,
    unpricedTokens: 0,
  });
  type Totals = ReturnType<typeof totals>;
  const total = totals();
  const providerTotals = new Map<string, Totals>();
  const modelTotals = new Map<string, Totals & { provider: string; model: string }>();

  function add(row: Totals, bucket: UsageBucket) {
    row.uncachedInputTokens += bucket.uncachedInputTokens;
    row.cachedInputTokens += bucket.cachedInputTokens;
    row.cacheWriteTokens += bucket.cacheWriteTokens ?? 0;
    row.partialCost ||= partialEstimate(bucket);
    row.incompleteCache ||= !!bucket.incompleteCache || missingCacheWrites(bucket);
    row.outputTokens += bucket.outputTokens;
    row.costUsd = roundUsd(row.costUsd + bucket.costUsd);
    row.reportedCostUsd = roundUsd(row.reportedCostUsd + bucket.reportedCostUsd);
    row.turns += bucket.turns;
    row.unpricedTokens += bucket.unpricedTokens ?? 0;
  }

  for (const { bucket, ts } of sourceBuckets) {
    if (ts < range.rangeStartMs || ts >= range.rangeEndMs) continue;
    if (filterProvider && bucket.provider !== filterProvider) continue;
    const model = normalizeModelName(bucket.model, bucket.provider);
    if (filterModel && model !== normalizeModelName(filterModel, bucket.provider)) continue;

    // Locate matching slot
    const slot = range.slots.find((s) => ts >= s.startMs && ts < s.endMs);
    if (!slot) continue;

    const pt = seriesMap.get(slot.key)!;
    if (partialEstimate(bucket)) pt.partialCost = true;
    if (bucket.unpricedTokens) pt.unpricedTokens = (pt.unpricedTokens ?? 0) + bucket.unpricedTokens;
    const bTotal = tokenCount(bucket);
    pt.uncachedInputTokens += bucket.uncachedInputTokens;
    pt.cachedInputTokens += bucket.cachedInputTokens;
    pt.cacheWriteTokens = (pt.cacheWriteTokens ?? 0) + (bucket.cacheWriteTokens ?? 0);
    pt.outputTokens += bucket.outputTokens;
    pt.totalTokens += bTotal;
    pt.costUsd = roundUsd(pt.costUsd + bucket.costUsd);
    pt.turns += bucket.turns;
    const provSlot = (pt.byProvider[bucket.provider] ??= { tokens: 0, costUsd: 0 });
    provSlot.tokens += bTotal;
    provSlot.costUsd = roundUsd(provSlot.costUsd + bucket.costUsd);

    add(total, bucket);
    const pAgg = providerTotals.get(bucket.provider) ?? totals();
    add(pAgg, bucket);
    providerTotals.set(bucket.provider, pAgg);
    const mk = JSON.stringify([bucket.provider, model]);
    const mAgg = modelTotals.get(mk) ?? { ...totals(), provider: bucket.provider, model };
    add(mAgg, bucket);
    modelTotals.set(mk, mAgg);
  }

  function metrics(row: Totals) {
    const totalTokens = tokenCount(row);
    const input = totalTokens - row.outputTokens;
    return {
      ...row,
      totalTokens,
      cacheHitRate: row.incompleteCache || !input ? null : row.cachedInputTokens / input,
    };
  }
  function breakdown(row: Totals) {
    const values = metrics(row);
    const numerator = total.costUsd > 0 ? row.costUsd : values.totalTokens;
    const denominator = total.costUsd > 0 ? total.costUsd : tokenCount(total);
    return {
      ...values,
      sharePct: denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : 0,
    };
  }
  const rank = (a: UsageProviderBreakdown, b: UsageProviderBreakdown) =>
    b.costUsd - a.costUsd || b.totalTokens - a.totalTokens;
  const byProvider = [...providerTotals]
    .map(([provider, row]) => ({ provider, ...breakdown(row) }))
    .sort(rank);
  const byModel: UsageModelBreakdown[] = [...modelTotals.values()]
    .map((row) => ({
      provider: row.provider,
      model: row.model,
      ...breakdown(row),
    }))
    .sort(rank);

  const pendingModels = new Set<string>();
  for (const item of options.inFlight ?? []) {
    providerSet.add(item.provider);
    if (filterProvider && item.provider !== filterProvider) continue;
    modelSet.add(item.model);
    if (filterModel && item.model === normalizeModelName(filterModel, item.provider))
      modelSources.add(canonicalUsageSource(item.provider));
    if (!offset && (!filterModel || item.model === normalizeModelName(filterModel, item.provider)))
      pendingModels.add(item.model);
  }
  const filterSource = filterProvider ? canonicalUsageSource(filterProvider) : '';
  const quotas = buildQuotaCards(state, now, { ...options, model: filterModel }).filter(
    (q) =>
      (!filterSource || canonicalUsageSource(q.sourceId) === filterSource) &&
      (!filterModel ||
        (modelSources.has(canonicalUsageSource(q.sourceId)) &&
          matchesWindowScope(q.sourceId, q.windowId, q.sourceId, filterModel))),
  );

  return {
    connected: query.connected,
    period: query.period,
    offset,
    rangeLabel: range.rangeLabel,
    rangeStartMs: range.rangeStartMs,
    rangeEndMs: range.rangeEndMs,
    verifyClaudeUsage: state.verifyClaudeUsage === true,
    pendingModels: [...pendingModels].sort(),
    summary: {
      ...metrics(total),
      activeModels: byModel.length,
      activeProviders: byProvider.length,
    },
    series: [...seriesMap.values()],
    byProvider,
    byModel,
    quotas,
    availableProviders: [...providerSet].sort(),
    availableModels: [...modelSet].sort(),
    pricingOverrides: state.pricingOverrides,
    lastUpdatedAt: state.updatedAt,
    trackingSinceMs,
  };
}

export function buildUsageSummary(
  state: TelemetryState,
  connected: boolean,
  now: number,
  tzOffsetMinutes = 0,
  options: QuotaCalibrationOptions = {},
): UsageSummaryOutput {
  const dash = buildUsageDashboard(
    state,
    { connected, period: 'day', offset: 0, tzOffsetMinutes },
    now,
    options,
  );
  let maxQuotaUsedPct: number | null = null;
  for (const q of dash.quotas) {
    if (maxQuotaUsedPct === null || q.usedPct > maxQuotaUsedPct) {
      maxQuotaUsedPct = q.usedPct;
    }
  }
  return {
    connected,
    todayTokens: dash.summary.totalTokens,
    todayCostUsd: dash.summary.costUsd,
    maxQuotaUsedPct,
    lastUpdatedAt: state.updatedAt,
  };
}
