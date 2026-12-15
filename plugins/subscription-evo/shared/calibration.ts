import { normalizeModelName, normalizeProviderName, roundUsd } from './pricing';
import {
  parseUtcDayKey,
  parseUtcHourKey,
  utcDayKey,
  utcHourKey,
  type CalibratedWindowCard,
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
const MAX_RECENT_EVENTS = 6000;
const MAX_SNAPSHOTS_PER_WINDOW = 200;
const MAX_CALIBRATION_SAMPLES_PER_WINDOW = 60;
const MIN_CALIBRATION_DELTA_PCT = 1.0;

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

export function quotaWindowKey(reportId: string, windowId: string): string {
  return `${reportId}::${windowId}`;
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
  const src = normalizeProviderName(sourceId);
  const prov = normalizeProviderName(provider);
  const win = windowId.toLowerCase();
  const mod = normalizeModelName(model, provider).toLowerCase();

  if (src !== prov) return false;

  if (src === 'claude') {
    if (win.includes('fable')) return mod.includes('fable');
    if (win.includes('opus')) return mod.includes('opus');
    if (win.includes('sonnet')) return mod.includes('sonnet');
    if (win.includes('haiku')) return mod.includes('haiku');
    return true;
  }

  if (src === 'antigravity') {
    if (win.startsWith('gemini')) return mod.includes('gemini');
    if (win.startsWith('3p') || win.includes('third')) return !mod.includes('gemini');
    return true;
  }

  return true;
}

function sameResetCycle(prev: QuotaSnapshotRecord, curr: IncomingQuotaWindow): boolean {
  if (prev.resetsAt && curr.resetsAt) {
    const prevMs = Date.parse(prev.resetsAt);
    const currMs = Date.parse(curr.resetsAt);
    if (Number.isFinite(prevMs) && Number.isFinite(currMs)) {
      return Math.abs(currMs - prevMs) <= 120_000;
    }
    return prev.resetsAt === curr.resetsAt;
  }
  if (!prev.resetsAt && !curr.resetsAt) {
    return curr.usedPct >= prev.usedPct;
  }
  // Transition from null resetsAt (0% idle) to first active window resetsAt
  return prev.usedPct === 0 && curr.usedPct > 0;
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

/**
 * Records cached Paseo quota snapshots and runs Mode A auto-calibration whenever
 * `usedPct` increases within the same reset window.
 */
export function recordQuotaSnapshots(
  state: TelemetryState,
  incoming: readonly IncomingQuotaWindow[],
  now: number,
  makeId: () => string,
): number {
  let addedSamples = 0;

  for (const item of incoming) {
    if (!Number.isFinite(item.usedPct) || item.usedPct < 0 || item.usedPct > 100) continue;
    const key = quotaWindowKey(item.reportId, item.windowId);
    const list = (state.quotaSnapshots[key] ??= []);
    const prev = list.at(-1);

    // Deduplicate identical fetches or unchanged readings within 10 minutes
    if (
      prev &&
      prev.fetchedAt === item.fetchedAt &&
      Math.abs(prev.usedPct - item.usedPct) < 0.001 &&
      (prev.resetsAt ?? null) === (item.resetsAt ?? null)
    ) {
      continue;
    }

    const effectiveTs = item.fetchedAt > 0 ? item.fetchedAt : now;
    if (prev && effectiveTs < prev.ts) continue;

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

    // Run Mode A calibration if we have a previous snapshot in the same reset cycle
    if (prev && sameResetCycle(prev, item)) {
      const deltaPct = record.usedPct - prev.usedPct;
      if (deltaPct >= MIN_CALIBRATION_DELTA_PCT) {
        const windowFrom = prev.ts;
        const windowTo = record.ts;
        let deltaCostUsd = 0;
        for (const ev of state.recentEvents) {
          if (ev.ts <= windowFrom || ev.ts > windowTo) continue;
          if (!matchesWindowScope(record.sourceId, record.windowId, ev.provider, ev.model))
            continue;
          deltaCostUsd += ev.costUsd;
        }
        deltaCostUsd = roundUsd(deltaCostUsd);

        const samples = (state.calibrationSamples[key] ??= []);
        const validBudgets = samples.filter((s) => s.valid).map((s) => s.estimatedBudgetUsd);
        const baselineMedian = validBudgets.length >= 3 ? rawMedian(validBudgets) : null;

        let valid = true;
        let rejectReason: CalibrationSample['rejectReason'];
        const estimatedBudgetUsd = deltaCostUsd > 0 ? roundUsd(deltaCostUsd / (deltaPct / 100)) : 0;

        if (deltaCostUsd <= 0.0001) {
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
          ts: record.ts,
          fromTs: windowFrom,
          reportId: record.reportId,
          sourceId: record.sourceId,
          windowId: record.windowId,
          resetsAt: record.resetsAt ?? null,
          deltaPct: Math.round(deltaPct * 1000) / 1000,
          deltaCostUsd,
          estimatedBudgetUsd,
          valid,
          ...(rejectReason ? { rejectReason } : {}),
        });
        if (samples.length > MAX_CALIBRATION_SAMPLES_PER_WINDOW) {
          samples.splice(0, samples.length - MAX_CALIBRATION_SAMPLES_PER_WINDOW);
        }
        addedSamples++;
      }
    }

    // Store snapshot (avoid bloating when usedPct didn't move and same resetsAt)
    if (
      prev &&
      Math.abs(prev.usedPct - record.usedPct) < 0.001 &&
      (prev.resetsAt ?? null) === (record.resetsAt ?? null) &&
      record.ts - prev.ts < 30 * 60_000
    ) {
      prev.fetchedAt = record.fetchedAt;
      prev.ts = record.ts;
      prev.planLabel = record.planLabel;
      prev.accountLabel = record.accountLabel;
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
    const kept = snaps.filter((s) => s.ts >= snapCutoff);
    state.quotaSnapshots[winKey] = kept.length ? kept : [latest];
  }
}

export function buildQuotaCards(state: TelemetryState, now: number): CalibratedWindowCard[] {
  const cards: CalibratedWindowCard[] = [];

  for (const [winKey, snaps] of Object.entries(state.quotaSnapshots)) {
    const latest = snaps.at(-1);
    if (!latest) continue;

    const samples = state.calibrationSamples[winKey] ?? [];
    const validSamples = samples.filter((s) => s.valid);
    const rejectedExternalCount = samples.filter(
      (s) => !s.valid && s.rejectReason === 'external_usage',
    ).length;

    // Recency-weighted median of valid samples (recent samples get higher weight)
    const recentValid = validSamples.slice(-30);
    const weightedInputs = recentValid.map((s, idx) => ({
      value: s.estimatedBudgetUsd,
      weight: (1 + idx / Math.max(1, recentValid.length)) * Math.min(10, Math.max(1, s.deltaPct)),
    }));
    const estimatedBudgetUsd =
      weightedInputs.length > 0 ? roundUsd(weightedMedian(weightedInputs) ?? 0) : null;

    const confidence: CalibratedWindowCard['confidence'] =
      validSamples.length >= 8
        ? 'high'
        : validSamples.length >= 3
          ? 'medium'
          : validSamples.length >= 1
            ? 'low'
            : 'none';

    const durationMs =
      (latest.durationSeconds ?? inferWindowDurationSeconds(latest.windowId)) * 1000;
    const resetsMs = latest.resetsAt ? Date.parse(latest.resetsAt) : NaN;
    const hasValidReset = Number.isFinite(resetsMs) && resetsMs > now - durationMs;
    const windowStartMs = hasValidReset ? resetsMs - durationMs : now - durationMs;

    // Aggregate local Paseo usage inside this active quota window
    let windowLocalCostUsd = 0;
    let windowLocalTokens = 0;
    const byModel = new Map<
      string,
      { provider: string; model: string; tokens: number; costUsd: number }
    >();

    for (const ev of state.recentEvents) {
      if (ev.ts < windowStartMs || ev.ts > now) continue;
      if (!matchesWindowScope(latest.sourceId, latest.windowId, ev.provider, ev.model)) continue;
      const tokens = ev.uncachedInputTokens + ev.cachedInputTokens + ev.outputTokens;
      windowLocalCostUsd += ev.costUsd;
      windowLocalTokens += tokens;
      const mk = `${ev.provider}::${ev.model}`;
      const agg = byModel.get(mk) ?? {
        provider: ev.provider,
        model: ev.model,
        tokens: 0,
        costUsd: 0,
      };
      agg.tokens += tokens;
      agg.costUsd += ev.costUsd;
      byModel.set(mk, agg);
    }
    windowLocalCostUsd = roundUsd(windowLocalCostUsd);

    const modelShares: ModelQuotaShare[] = [...byModel.values()]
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

    // Burn rate over elapsed active window (at least 15 min elapsed to avoid noisy spikes)
    const elapsedMs = Math.max(0, now - windowStartMs);
    const elapsedHours = elapsedMs / HOUR_MS;
    let burnRateUsdPerHour: number | null = null;
    let burnRatePctPerHour: number | null = null;

    if (elapsedHours >= 0.25 && latest.usedPct > 0) {
      burnRatePctPerHour = Math.round((latest.usedPct / elapsedHours) * 100) / 100;
      if (windowLocalCostUsd > 0) {
        burnRateUsdPerHour = Math.round((windowLocalCostUsd / elapsedHours) * 1000) / 1000;
      }
    }

    let etaToLimitMs: number | null = null;
    let projectedPctAtReset: number | null = null;
    if (burnRatePctPerHour && burnRatePctPerHour > 0.05) {
      if (latest.remainingPct > 0) {
        etaToLimitMs = Math.round((latest.remainingPct / burnRatePctPerHour) * HOUR_MS);
      } else {
        etaToLimitMs = 0;
      }
      if (hasValidReset && resetsMs > now) {
        const remainingHours = (resetsMs - now) / HOUR_MS;
        projectedPctAtReset =
          Math.round((latest.usedPct + burnRatePctPerHour * remainingHours) * 10) / 10;
      }
    }

    const estimatedRemainingUsd =
      estimatedBudgetUsd !== null
        ? roundUsd(estimatedBudgetUsd * (latest.remainingPct / 100))
        : null;

    // External drift detection: official usedPct significantly exceeds local implied pct
    let externalDriftDetected = false;
    if (estimatedBudgetUsd && estimatedBudgetUsd > 0 && latest.usedPct >= 10) {
      const localImpliedPct = (windowLocalCostUsd / estimatedBudgetUsd) * 100;
      if (latest.usedPct - localImpliedPct >= 15) {
        externalDriftDetected = true;
      }
    } else if (rejectedExternalCount >= 2 && validSamples.length === 0) {
      externalDriftDetected = true;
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
      sampleCount: validSamples.length,
      rejectedExternalCount,
      lastCalibratedAt: validSamples.at(-1)?.ts ?? null,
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

function inferWindowDurationSeconds(windowId: string): number {
  const lower = windowId.toLowerCase();
  if (lower.includes('5h') || lower.includes('five_hour') || lower.includes('session')) {
    return 18_000;
  }
  if (lower.includes('week')) return 604_800;
  if (lower.includes('day') || lower.includes('24h')) return 86_400;
  if (lower.includes('month')) return 2_592_000;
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
  const quotas = buildQuotaCards(state, now).filter(
    (q) => !filterProvider || q.sourceId === filterProvider,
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
