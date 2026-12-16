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
const MAX_AGENT_BASELINES = 500;
const MIN_CALIBRATION_DELTA_PCT = 1.0;
const MAX_INFLIGHT_HOLD_MS = 2 * HOUR_MS;
const RESET_TIMESTAMP_TOLERANCE_MS = 120_000;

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
  const win = windowId.toLowerCase();
  const mod = normalizeModelName(model, provider).toLowerCase();

  if (src !== prov) return false;

  if (src === 'claude') {
    if (win.includes('fable')) return mod.includes('fable');
    if (win.includes('opus')) return mod.includes('opus');
    if (win.includes('sonnet')) return mod.includes('sonnet');
    if (win.includes('haiku')) return mod.includes('haiku');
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

function addToBucket(
  map: Record<string, UsageBucket>,
  timeKey: string,
  event: UsageEventRecord,
  isNewTurn: boolean,
) {
  const key = `${timeKey}|${event.provider}|${event.model}`;
  const unpricedTokens =
    event.costSource === 'unpriced'
      ? event.uncachedInputTokens + event.cachedInputTokens + event.outputTokens
      : 0;
  const existing = map[key];
  if (existing) {
    if (unpricedTokens) existing.unpricedTokens = (existing.unpricedTokens ?? 0) + unpricedTokens;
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
    if (!matchesWindowScope(window.sourceId, window.windowId, item.provider, item.model)) continue;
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
  ignoreEventIds?: ReadonlySet<string>,
): boolean {
  const samples = (state.calibrationSamples[key] ??= []);
  let windowFrom = anchor.ts;
  const windowTo = target.ts;
  let deltaPct = target.usedPct - anchor.usedPct;
  if (deltaPct < MIN_CALIBRATION_DELTA_PCT || windowTo < windowFrom) return false;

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

  let deltaCostUsd = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;

  for (const ev of state.recentEvents) {
    if (ignoreEventIds?.has(ev.id)) continue;
    const fraction = eventContributionInWindow(ev, windowFrom, windowTo);
    if (fraction <= 0) continue;
    if (!matchesWindowScope(target.sourceId, target.windowId, ev.provider, ev.model)) continue;
    if (!matchesAccountScope(target.reportId, target.sourceId, ev.reportId, reportsBySource))
      continue;
    const evTokens = ev.uncachedInputTokens + ev.cachedInputTokens + ev.outputTokens;
    if (ev.costSource === 'unpriced') {
      unpricedTokens += Math.round(evTokens * fraction);
    } else {
      pricedTokens += Math.round(evTokens * fraction);
      deltaCostUsd += ev.costUsd * fraction;
    }
  }
  deltaCostUsd = roundUsd(deltaCostUsd);

  const planScopedBudgets = samples
    .filter(
      (s) => s.valid && s.deltaCostUsd > 0.0001 && !planLabelChanged(s.planLabel, target.planLabel),
    )
    .slice(-30)
    .map((s) => ({
      value: s.estimatedBudgetUsd,
      weight: Math.min(20, Math.max(1, s.deltaPct)),
    }));
  const baselineMedian = planScopedBudgets.length >= 3 ? weightedMedian(planScopedBudgets) : null;

  let valid = true;
  let rejectReason: CalibrationSample['rejectReason'];
  const estimatedBudgetUsd = deltaCostUsd > 0 ? roundUsd(deltaCostUsd / (deltaPct / 100)) : 0;
  const totalIntervalTokens = pricedTokens + unpricedTokens;

  if (
    unpricedTokens > 0 &&
    (deltaCostUsd <= 0.0001 ||
      (totalIntervalTokens > 0 && unpricedTokens / totalIntervalTokens > 0.05))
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

/**
 * Records cached Paseo quota snapshots and runs Mode A auto-calibration whenever
 * `usedPct` increases within the same reset window.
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

    // Deduplicate identical fetches (tolerant to microsecond resetsAt jitter)
    if (
      prev &&
      prev.fetchedAt === item.fetchedAt &&
      Math.abs(prev.usedPct - item.usedPct) < 0.001 &&
      sameResetTimestamp(prev.resetsAt, item.resetsAt) &&
      !planLabelChanged(prev.planLabel, item.planLabel)
    ) {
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

    if (
      !anchor ||
      !sameResetCycle(anchor, record) ||
      planLabelChanged(anchor.planLabel, record.planLabel)
    ) {
      anchors[key] = {
        ts: effectiveTs,
        usedPct: record.usedPct,
        resetsAt: record.resetsAt,
        planLabel: record.planLabel,
        isExactBoundary: record.usedPct === 0,
      };
    } else if (record.usedPct < anchor.usedPct - 0.001) {
      // Rolling window decay within same reset cycle: re-seat anchor at lower reading
      anchors[key] = {
        ts: effectiveTs,
        usedPct: record.usedPct,
        resetsAt: record.resetsAt ?? anchor.resetsAt ?? null,
        planLabel: record.planLabel ?? anchor.planLabel ?? null,
        isExactBoundary: false,
      };
    } else {
      if (!anchor.resetsAt && record.resetsAt) anchor.resetsAt = record.resetsAt;
      if (!anchor.planLabel && record.planLabel) anchor.planLabel = record.planLabel;

      const deltaPct = record.usedPct - anchor.usedPct;
      if (deltaPct >= MIN_CALIBRATION_DELTA_PCT) {
        const deferForInFlight = hasMatchingInFlightTurn(
          record,
          effectiveTs,
          options.inFlight,
          reportsBySource,
        );
        if (!deferForInFlight) {
          // Cold-start unanchored integer 1% tick only measures the random residual tail (0..1%)
          // before the first integer threshold crossing. Seat the exact boundary on that 1% tick
          // when we are mid-window on integer readings; jumps >= 2% or from 0% calibrate immediately.
          const isUnanchoredResidualTick =
            !anchor.isExactBoundary &&
            anchor.usedPct > 0 &&
            isIntegerReading(anchor.usedPct) &&
            isIntegerReading(record.usedPct) &&
            deltaPct < 2 &&
            effectiveTs - anchor.ts < 10 * 60_000;

          if (!isUnanchoredResidualTick) {
            const emitted = emitCalibrationSample(
              state,
              key,
              anchor,
              {
                ts: effectiveTs,
                reportId: record.reportId,
                sourceId: record.sourceId,
                windowId: record.windowId,
                planLabel: record.planLabel ?? null,
                resetsAt: record.resetsAt ?? null,
                usedPct: record.usedPct,
              },
              reportsBySource,
              makeId,
            );
            if (emitted) addedSamples++;
          }

          anchors[key] = {
            ts: effectiveTs,
            usedPct: record.usedPct,
            resetsAt: record.resetsAt ?? anchor.resetsAt ?? null,
            planLabel: record.planLabel ?? anchor.planLabel ?? null,
            isExactBoundary: true,
          };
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

    state.updatedAt = Math.max(state.updatedAt, now);
  }

  return addedSamples;
}

/**
 * Settles any deferred quota calibrations immediately when an in-flight non-step turn finishes
 * right after a fresh quota reading already observed the increased `usedPct`.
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

  for (const [key, snaps] of Object.entries(state.quotaSnapshots)) {
    const latest = snaps.at(-1);
    const anchor = anchors[key];
    if (!latest || !anchor) continue;
    if (!sameResetCycle(anchor, latest) || planLabelChanged(anchor.planLabel, latest.planLabel))
      continue;
    const deltaPct = latest.usedPct - anchor.usedPct;
    if (deltaPct < MIN_CALIBRATION_DELTA_PCT) continue;
    const latestObs = Math.max(latest.ts, latest.fetchedAt);
    // Only settle against a recent reading (within 5 minutes); older readings will settle on next poll
    if (now - latestObs > 5 * 60_000) continue;
    const settleTs = Math.max(latestObs, now);
    if (hasMatchingInFlightTurn(latest, settleTs, options.inFlight, reportsBySource)) continue;

    if (
      emitCalibrationSample(
        state,
        key,
        anchor,
        {
          ts: settleTs,
          reportId: latest.reportId,
          sourceId: latest.sourceId,
          windowId: latest.windowId,
          planLabel: latest.planLabel ?? null,
          resetsAt: latest.resetsAt ?? null,
          usedPct: latest.usedPct,
        },
        reportsBySource,
        makeId,
      )
    ) {
      added++;
      anchors[key] = {
        ts: settleTs,
        usedPct: latest.usedPct,
        resetsAt: latest.resetsAt ?? anchor.resetsAt ?? null,
        planLabel: latest.planLabel ?? anchor.planLabel ?? null,
        isExactBoundary: true,
      };
    }
  }

  if (added > 0) state.updatedAt = Math.max(state.updatedAt, now);
  return added;
}

/**
 * One-time migration from v1 calibration state (which could overwrite transition timestamps
 * on unchanged polls and double-count session-cumulative reported costs across turns).
 */
export function migrateCalibrationState(
  state: TelemetryState,
  now: number,
  makeId: () => string = () => `cal-${Math.random().toString(36).slice(2, 10)}`,
): void {
  if (state.calibrationVersion === CURRENT_CALIBRATION_VERSION) return;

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

  const oldestEventTs = state.recentEvents[0]?.ts ?? Infinity;
  const oldSamples = state.calibrationSamples;
  const oldSnapshots = state.quotaSnapshots;

  state.calibrationSamples = {};
  state.calibrationAnchors = {};
  state.quotaSnapshots = {};

  // Pre-seed distinct report IDs across all windows so multi-account checks remain accurate during replay
  const allSnapshotsByKey = Object.entries(oldSnapshots);
  for (const [winKey, snaps] of allSnapshotsByKey) {
    if (snaps.length > 0) {
      state.quotaSnapshots[winKey] = [snaps[0]!];
    }
  }
  const reportsBySource = countDistinctReportsBySource(state);
  state.quotaSnapshots = {};

  for (const [winKey, snaps] of allSnapshotsByKey) {
    if (!snaps.length) continue;
    const replayable = snaps.filter((s) => Math.max(s.ts, s.fetchedAt) >= oldestEventTs);

    if (replayable.length < 2) {
      // No replayable snapshot transitions inside `recentEvents` window: keep clean multi-point historical samples
      const priorValid = (oldSamples[winKey] ?? []).filter(
        (s) => s.valid && s.deltaPct >= 5 && s.estimatedBudgetUsd > 0,
      );
      if (priorValid.length) state.calibrationSamples[winKey] = priorValid;
      state.quotaSnapshots[winKey] = snaps.slice(-MAX_SNAPSHOTS_PER_WINDOW);
      const last = snaps.at(-1)!;
      state.calibrationAnchors[winKey] = {
        ts: last.ts,
        usedPct: last.usedPct,
        resetsAt: last.resetsAt ?? null,
        planLabel: last.planLabel ?? null,
        isExactBoundary: last.usedPct === 0,
      };
      continue;
    }

    // Coalesce snapshots cleanly while replaying calibration over transitions covered by recentEvents
    const rebuiltSnaps: QuotaSnapshotRecord[] = [];
    let anchor: CalibrationAnchorRecord | null = null;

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

      const effTs = Math.max(snap.ts, snap.fetchedAt);
      if (
        !anchor ||
        !sameResetCycle(anchor, snap) ||
        planLabelChanged(anchor.planLabel, snap.planLabel)
      ) {
        anchor = {
          ts: effTs,
          usedPct: snap.usedPct,
          resetsAt: snap.resetsAt ?? null,
          planLabel: snap.planLabel ?? null,
          isExactBoundary: snap.usedPct === 0,
        };
      } else if (snap.usedPct < anchor.usedPct - 0.001) {
        anchor = {
          ts: effTs,
          usedPct: snap.usedPct,
          resetsAt: snap.resetsAt ?? anchor.resetsAt ?? null,
          planLabel: snap.planLabel ?? anchor.planLabel ?? null,
          isExactBoundary: false,
        };
      } else if (snap.usedPct - anchor.usedPct >= MIN_CALIBRATION_DELTA_PCT) {
        const snapSource = canonicalUsageSource(snap.sourceId);
        const overlapsSuspectTurn = suspectSourceRanges.some(
          (r) => r.source === snapSource && effTs >= r.fromTs && anchor!.ts <= r.toTs,
        );
        if (anchor.ts >= oldestEventTs && !overlapsSuspectTurn) {
          emitCalibrationSample(
            state,
            winKey,
            anchor,
            {
              ts: effTs,
              reportId: snap.reportId,
              sourceId: snap.sourceId,
              windowId: snap.windowId,
              planLabel: snap.planLabel ?? null,
              resetsAt: snap.resetsAt ?? null,
              usedPct: snap.usedPct,
            },
            reportsBySource,
            makeId,
            suspectEventIds,
          );
        }
        anchor = {
          ts: effTs,
          usedPct: snap.usedPct,
          resetsAt: snap.resetsAt ?? anchor.resetsAt ?? null,
          planLabel: snap.planLabel ?? anchor.planLabel ?? null,
          isExactBoundary: true,
        };
      }
    }

    state.quotaSnapshots[winKey] = rebuiltSnaps.slice(-MAX_SNAPSHOTS_PER_WINDOW);
    if (anchor) state.calibrationAnchors[winKey] = anchor;
  }

  state.calibrationVersion = CURRENT_CALIBRATION_VERSION;
  state.updatedAt = Math.max(state.updatedAt, now);
}

export function pruneTelemetryState(state: TelemetryState, now: number) {
  const eventCutoff = now - RECENT_EVENT_RETENTION_MS;
  if (state.recentEvents.length) {
    state.recentEvents = state.recentEvents.filter((e) => e.ts >= eventCutoff);
    if (state.recentEvents.length > MAX_RECENT_EVENTS) {
      state.recentEvents = state.recentEvents.slice(-MAX_RECENT_EVENTS);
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
  const planScoped = samples.filter((s) => !planLabelChanged(s.planLabel, currentPlanLabel));
  let zeroCostExternalCount = 0;
  const priced: CalibrationSample[] = [];

  for (const s of planScoped) {
    if (s.rejectReason === 'zero_cost') continue;
    if (s.deltaCostUsd <= 0.0001 || s.deltaPct <= 0) {
      if (s.rejectReason === 'external_usage' || s.deltaCostUsd <= 0.0001) {
        zeroCostExternalCount++;
      }
      continue;
    }
    priced.push(s);
  }

  let activePriced = priced.slice(-30);
  if (!activePriced.length) {
    return {
      estimatedBudgetUsd: null,
      confidence: 'none',
      inlierCount: 0,
      rejectedExternalCount: zeroCostExternalCount,
      lastCalibratedAt: null,
    };
  }

  const ratioOf = (s: CalibrationSample) => s.deltaCostUsd / (s.deltaPct / 100);
  let refMedian = weightedMedian(
    activePriced.map((s) => ({
      value: ratioOf(s),
      weight: Math.min(20, Math.max(1, s.deltaPct)),
    })),
  );

  // Regime-shift adaptation: if subscription limit changed without a planLabel change,
  // 3+ consecutive recent consistent samples at the new tier supersede stale history.
  if (activePriced.length >= 6 && refMedian !== null) {
    const tail3 = activePriced.slice(-3);
    const tailRatios = tail3.map(ratioOf);
    const minTail = Math.min(...tailRatios);
    const maxTail = Math.max(...tailRatios);
    const shiftedUp = tailRatios.every((r) => r > refMedian! * 4.0);
    const shiftedDown = tailRatios.every((r) => r < refMedian! * 0.25);
    if ((shiftedUp || shiftedDown) && minTail > 0 && maxTail <= minTail * 2.5) {
      const tailMedian = rawMedian(tailRatios)!;
      let startIdx = activePriced.length - 3;
      while (startIdx > 0) {
        const r = ratioOf(activePriced[startIdx - 1]!);
        if (r >= tailMedian * 0.4 && r <= tailMedian * 2.5) startIdx--;
        else break;
      }
      activePriced = activePriced.slice(startIdx);
      refMedian = tailMedian;
      zeroCostExternalCount = 0;
    }
  }

  const inliers: CalibrationSample[] = [];
  let lowRatioExternalCount = 0;

  if (activePriced.length < 3 || refMedian === null) {
    for (const s of activePriced) {
      if (s.valid || s.rejectReason === undefined) inliers.push(s);
      else if (s.rejectReason === 'external_usage') lowRatioExternalCount++;
    }
  } else {
    for (const s of activePriced) {
      const r = ratioOf(s);
      if (r < refMedian * 0.25) {
        lowRatioExternalCount++;
      } else if (r <= refMedian * 4.0) {
        inliers.push(s);
      }
    }
  }

  const rejectedExternalCount = zeroCostExternalCount + lowRatioExternalCount;
  if (!inliers.length) {
    return {
      estimatedBudgetUsd: null,
      confidence: 'none',
      inlierCount: 0,
      rejectedExternalCount,
      lastCalibratedAt: null,
    };
  }

  // Telescoping recency-weighted ratio of sums: cancels intermediate integer-% quantization errors.
  let weightedCost = 0;
  let weightedPctFraction = 0;
  let totalDeltaPct = 0;
  const n = inliers.length;
  for (let i = 0; i < n; i++) {
    const s = inliers[i]!;
    const recencyWeight = 0.5 ** ((n - 1 - i) / 10);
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

function aggregateWindowUsage(
  state: TelemetryState,
  window: { reportId: string; sourceId: string; windowId: string },
  fromMs: number,
  toMs: number,
  reportsBySource: ReadonlyMap<string, ReadonlySet<string>>,
): {
  totalCostUsd: number;
  totalTokens: number;
  unpricedTokens: number;
  byModel: Map<string, { provider: string; model: string; tokens: number; costUsd: number }>;
} {
  const byModel = new Map<
    string,
    { provider: string; model: string; tokens: number; costUsd: number }
  >();
  if (toMs <= fromMs) {
    return { totalCostUsd: 0, totalTokens: 0, unpricedTokens: 0, byModel };
  }

  let totalCostUsd = 0;
  let totalTokens = 0;
  let unpricedTokens = 0;

  const addModelUsage = (
    provider: string,
    model: string,
    tokens: number,
    costUsd: number,
    unpriced: number,
  ) => {
    if (tokens <= 0 && costUsd <= 0) return;
    totalCostUsd += costUsd;
    totalTokens += tokens;
    unpricedTokens += unpriced;
    const mk = `${provider}::${model}`;
    const agg = byModel.get(mk) ?? { provider, model, tokens: 0, costUsd: 0 };
    agg.tokens += tokens;
    agg.costUsd += costUsd;
    byModel.set(mk, agg);
  };

  const oldestRecentTs = state.recentEvents[0]?.ts ?? Infinity;
  const oldestRecentHourStart = Number.isFinite(oldestRecentTs)
    ? Math.floor(oldestRecentTs / HOUR_MS) * HOUR_MS
    : Infinity;
  const distinctForSource = reportsBySource.get(canonicalUsageSource(window.sourceId));
  const singleAccount = !distinctForSource || distinctForSource.size <= 1;
  let hasEvictedHourlyHistory = false;
  if (singleAccount && oldestRecentTs > fromMs) {
    for (const bucket of Object.values(state.hourlyBuckets)) {
      const hourStart = parseUtcHourKey(bucket.key);
      if (hourStart > 0 && hourStart < oldestRecentHourStart && hourStart + HOUR_MS > fromMs) {
        hasEvictedHourlyHistory = true;
        break;
      }
    }
  }

  // When `recentEvents` evicted older events (e.g. >6000 Codex steps within a 7-day window),
  // backfill evicted hours from 45-day `hourlyBuckets` and stitch exact `recentEvents` for the tail.
  const stitchHourMs = hasEvictedHourlyHistory
    ? Math.min(
        toMs,
        Number.isFinite(oldestRecentHourStart) ? oldestRecentHourStart + HOUR_MS : toMs,
      )
    : fromMs;

  if (hasEvictedHourlyHistory && stitchHourMs > fromMs) {
    for (const bucket of Object.values(state.hourlyBuckets)) {
      const hourStart = parseUtcHourKey(bucket.key);
      if (hourStart <= 0) continue;
      const hourEnd = hourStart + HOUR_MS;
      if (hourEnd <= fromMs || hourStart >= stitchHourMs) continue;
      if (!matchesWindowScope(window.sourceId, window.windowId, bucket.provider, bucket.model))
        continue;
      const overlap = Math.min(hourEnd, stitchHourMs) - Math.max(hourStart, fromMs);
      const frac = Math.min(1, Math.max(0, overlap / HOUR_MS));
      if (frac <= 0) continue;
      const bTokens = bucket.uncachedInputTokens + bucket.cachedInputTokens + bucket.outputTokens;
      addModelUsage(
        bucket.provider,
        bucket.model,
        Math.round(bTokens * frac),
        bucket.costUsd * frac,
        Math.round((bucket.unpricedTokens ?? 0) * frac),
      );
    }
  }

  const eventFloorMs = hasEvictedHourlyHistory ? stitchHourMs : fromMs;
  for (const ev of state.recentEvents) {
    // At the stitch boundary `stitchHourMs` (an exact UTC hour start), events with `ts === stitchHourMs`
    // belong to the new UTC hour (not the `< stitchHourMs` hourly buckets), so include `>= eventFloorMs`.
    const frac =
      ev.startedAt !== undefined && ev.startedAt < ev.ts
        ? eventContributionInWindow(ev, eventFloorMs, toMs)
        : ev.ts >= eventFloorMs && ev.ts <= toMs
          ? 1
          : 0;
    if (frac <= 0) continue;
    if (!matchesWindowScope(window.sourceId, window.windowId, ev.provider, ev.model)) continue;
    if (!matchesAccountScope(window.reportId, window.sourceId, ev.reportId, reportsBySource))
      continue;
    const evTokens = ev.uncachedInputTokens + ev.cachedInputTokens + ev.outputTokens;
    const evUnpriced = ev.costSource === 'unpriced' ? Math.round(evTokens * frac) : 0;
    addModelUsage(
      ev.provider,
      ev.model,
      Math.round(evTokens * frac),
      ev.costUsd * frac,
      evUnpriced,
    );
  }

  return {
    totalCostUsd: roundUsd(totalCostUsd),
    totalTokens,
    unpricedTokens,
    byModel,
  };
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
  return out;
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

export function buildQuotaCards(state: TelemetryState, now: number): CalibratedWindowCard[] {
  const cards: CalibratedWindowCard[] = [];
  const reportsBySource = countDistinctReportsBySource(state);

  for (const [winKey, snaps] of Object.entries(state.quotaSnapshots)) {
    const latest = snaps.at(-1);
    if (!latest) continue;

    const samples = state.calibrationSamples[winKey] ?? [];
    const evalResult = evaluateWindowSamples(samples, latest.planLabel);
    const { estimatedBudgetUsd, confidence, inlierCount, rejectedExternalCount, lastCalibratedAt } =
      evalResult;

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
    const windowLocalCostUsd = windowUsage.totalCostUsd;
    const windowLocalTokens = windowUsage.totalTokens;

    const modelShares: ModelQuotaShare[] = [...windowUsage.byModel.values()]
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens)
      .slice(0, 8)
      .map((m) => ({
        provider: m.provider,
        model: m.model,
        tokens: m.tokens,
        costUsd: roundUsd(m.costUsd),
        estimatedQuotaPct:
          estimatedBudgetUsd && estimatedBudgetUsd > 0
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
        if (rateUsage.totalCostUsd > 0 || burnRatePctPerHour === 0) {
          burnRateUsdPerHour =
            rateUsage.totalCostUsd > 0
              ? Math.round((rateUsage.totalCostUsd / rateWindowHours) * 1000) / 1000
              : null;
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

    if (!hasSignificantUnpriced && latest.usedPct >= 10) {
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
): UsageDashboardOutput {
  const offset = Math.max(-24, Math.min(0, Math.trunc(query.offset ?? 0)));
  const tzOffsetMinutes = Math.max(-840, Math.min(840, Math.trunc(query.tzOffsetMinutes ?? 0)));
  const filterProvider = query.provider ? normalizeProviderName(query.provider) : '';
  const filterModel = query.model?.trim() ?? '';

  const range = computeRange(query.period, offset, now, tzOffsetMinutes);

  // Collect all known providers & models across all stored daily buckets
  const providerSet = new Set<string>();
  const modelSet = new Set<string>();
  let trackingSinceMs: number | null = null;

  for (const b of Object.values(state.dailyBuckets)) {
    providerSet.add(b.provider);
    if (!filterProvider || b.provider === filterProvider) {
      modelSet.add(b.model);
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

  const providerTotals = new Map<
    string,
    {
      uncachedInputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      costUsd: number;
      reportedCostUsd: number;
      turns: number;
    }
  >();
  const modelTotals = new Map<
    string,
    {
      provider: string;
      model: string;
      unpricedTokens: number;
      uncachedInputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      costUsd: number;
      reportedCostUsd: number;
      turns: number;
    }
  >();

  let totalUncached = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let totalCost = 0;
  let totalReportedCost = 0;
  let totalTurns = 0;

  for (const { bucket, ts } of sourceBuckets) {
    if (ts < range.rangeStartMs || ts >= range.rangeEndMs) continue;
    if (filterProvider && bucket.provider !== filterProvider) continue;
    if (filterModel && bucket.model !== filterModel) continue;

    // Locate matching slot
    const slot = range.slots.find((s) => ts >= s.startMs && ts < s.endMs);
    if (!slot) continue;

    const pt = seriesMap.get(slot.key)!;
    if (bucket.unpricedTokens) pt.unpricedTokens = (pt.unpricedTokens ?? 0) + bucket.unpricedTokens;
    const bTotal = bucket.uncachedInputTokens + bucket.cachedInputTokens + bucket.outputTokens;
    pt.uncachedInputTokens += bucket.uncachedInputTokens;
    pt.cachedInputTokens += bucket.cachedInputTokens;
    pt.outputTokens += bucket.outputTokens;
    pt.totalTokens += bTotal;
    pt.costUsd = roundUsd(pt.costUsd + bucket.costUsd);
    pt.turns += bucket.turns;
    const provSlot = (pt.byProvider[bucket.provider] ??= { tokens: 0, costUsd: 0 });
    provSlot.tokens += bTotal;
    provSlot.costUsd = roundUsd(provSlot.costUsd + bucket.costUsd);

    totalUncached += bucket.uncachedInputTokens;
    totalCached += bucket.cachedInputTokens;
    totalOutput += bucket.outputTokens;
    totalCost = roundUsd(totalCost + bucket.costUsd);
    totalReportedCost = roundUsd(totalReportedCost + bucket.reportedCostUsd);
    totalTurns += bucket.turns;

    const pAgg = providerTotals.get(bucket.provider) ?? {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      reportedCostUsd: 0,
      turns: 0,
    };
    pAgg.uncachedInputTokens += bucket.uncachedInputTokens;
    pAgg.cachedInputTokens += bucket.cachedInputTokens;
    pAgg.outputTokens += bucket.outputTokens;
    pAgg.costUsd = roundUsd(pAgg.costUsd + bucket.costUsd);
    pAgg.reportedCostUsd = roundUsd(pAgg.reportedCostUsd + bucket.reportedCostUsd);
    pAgg.turns += bucket.turns;
    providerTotals.set(bucket.provider, pAgg);

    const mk = `${bucket.provider}::${bucket.model}`;
    const mAgg = modelTotals.get(mk) ?? {
      provider: bucket.provider,
      model: bucket.model,
      unpricedTokens: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      reportedCostUsd: 0,
      turns: 0,
    };
    mAgg.unpricedTokens += bucket.unpricedTokens ?? 0;
    mAgg.uncachedInputTokens += bucket.uncachedInputTokens;
    mAgg.cachedInputTokens += bucket.cachedInputTokens;
    mAgg.outputTokens += bucket.outputTokens;
    mAgg.costUsd = roundUsd(mAgg.costUsd + bucket.costUsd);
    mAgg.reportedCostUsd = roundUsd(mAgg.reportedCostUsd + bucket.reportedCostUsd);
    mAgg.turns += bucket.turns;
    modelTotals.set(mk, mAgg);
  }

  const grandTotalTokens = totalUncached + totalCached + totalOutput;
  const shareDenom = totalCost > 0 ? totalCost : grandTotalTokens;

  const byProvider: UsageProviderBreakdown[] = [...providerTotals.entries()]
    .map(([provider, v]) => {
      const totalTokens = v.uncachedInputTokens + v.cachedInputTokens + v.outputTokens;
      const inputTotal = v.uncachedInputTokens + v.cachedInputTokens;
      const shareNum = totalCost > 0 ? v.costUsd : totalTokens;
      return {
        provider,
        uncachedInputTokens: v.uncachedInputTokens,
        cachedInputTokens: v.cachedInputTokens,
        outputTokens: v.outputTokens,
        totalTokens,
        costUsd: v.costUsd,
        reportedCostUsd: v.reportedCostUsd,
        cacheHitRate: inputTotal > 0 ? v.cachedInputTokens / inputTotal : 0,
        turns: v.turns,
        sharePct: shareDenom > 0 ? Math.round((shareNum / shareDenom) * 1000) / 10 : 0,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const byModel: UsageModelBreakdown[] = [...modelTotals.values()]
    .map((v) => {
      const totalTokens = v.uncachedInputTokens + v.cachedInputTokens + v.outputTokens;
      const inputTotal = v.uncachedInputTokens + v.cachedInputTokens;
      const shareNum = totalCost > 0 ? v.costUsd : totalTokens;
      return {
        provider: v.provider,
        model: v.model,
        unpricedTokens: v.unpricedTokens,
        uncachedInputTokens: v.uncachedInputTokens,
        cachedInputTokens: v.cachedInputTokens,
        outputTokens: v.outputTokens,
        totalTokens,
        costUsd: v.costUsd,
        reportedCostUsd: v.reportedCostUsd,
        cacheHitRate: inputTotal > 0 ? v.cachedInputTokens / inputTotal : 0,
        turns: v.turns,
        sharePct: shareDenom > 0 ? Math.round((shareNum / shareDenom) * 1000) / 10 : 0,
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

  const allInput = totalUncached + totalCached;
  const filterSource = filterProvider ? canonicalUsageSource(filterProvider) : '';
  const quotas = buildQuotaCards(state, now).filter(
    (q) => !filterSource || canonicalUsageSource(q.sourceId) === filterSource,
  );

  return {
    connected: query.connected,
    period: query.period,
    offset,
    rangeLabel: range.rangeLabel,
    rangeStartMs: range.rangeStartMs,
    rangeEndMs: range.rangeEndMs,
    summary: {
      unpricedTokens: byModel.reduce((n, row) => n + (row.unpricedTokens ?? 0), 0),
      uncachedInputTokens: totalUncached,
      cachedInputTokens: totalCached,
      outputTokens: totalOutput,
      totalTokens: grandTotalTokens,
      costUsd: totalCost,
      reportedCostUsd: totalReportedCost,
      cacheHitRate: allInput > 0 ? totalCached / allInput : 0,
      turns: totalTurns,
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
): UsageSummaryOutput {
  const dash = buildUsageDashboard(
    state,
    { connected, period: 'day', offset: 0, tzOffsetMinutes },
    now,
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
