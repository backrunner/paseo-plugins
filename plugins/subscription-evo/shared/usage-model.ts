import { z } from 'zod';
import { ModelPriceRule } from './pricing';

export const UsagePeriod = z.enum(['day', 'week', 'month']);
export type UsagePeriod = z.infer<typeof UsagePeriod>;

export const CostSourceSchema = z.enum(['reported', 'estimated', 'unpriced']);

export const UsageEventRecord = z.object({
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  id: z.string().min(1),
  ts: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().optional(),
  agentId: z.string().min(1),
  reportId: z.string().nullable().optional(),
  provider: z.string().min(1),
  model: z.string().min(1),
  turnId: z.string().nullable().optional(),
  uncachedInputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
  costSource: CostSourceSchema,
  mode: z.enum(['delta', 'step']),
});
export type UsageEventRecord = z.infer<typeof UsageEventRecord>;

export const UsageBucket = z.object({
  partialCost: z.boolean().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  incompleteCache: z.boolean().optional(),
  unpricedTokens: z.number().int().nonnegative().optional(),
  key: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  uncachedInputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
  reportedCostUsd: z.number().finite().nonnegative(),
  turns: z.number().int().nonnegative(),
  events: z.number().int().nonnegative(),
});
export type UsageBucket = z.infer<typeof UsageBucket>;

export const QuotaSnapshotRecord = z.object({
  id: z.string().min(1),
  ts: z.number().int().nonnegative(),
  fetchedAt: z.number().int().nonnegative(),
  reportId: z.string().min(1),
  sourceId: z.string().min(1),
  sourceLabel: z.string().min(1),
  accountLabel: z.string().nullable().optional(),
  planLabel: z.string().nullable().optional(),
  windowId: z.string().min(1),
  windowLabel: z.string().min(1),
  shortLabel: z.string().nullable().optional(),
  durationSeconds: z.number().finite().positive().nullable().optional(),
  usedPct: z.number().finite().min(0).max(100),
  remainingPct: z.number().finite().min(0).max(100),
  resetsAt: z.string().nullable().optional(),
});
export type QuotaSnapshotRecord = z.infer<typeof QuotaSnapshotRecord>;

export const CURRENT_CALIBRATION_VERSION = 3;

export const CalibrationSample = z.object({
  id: z.string().min(1),
  ts: z.number().int().nonnegative(),
  fromTs: z.number().int().nonnegative(),
  reportId: z.string().min(1),
  sourceId: z.string().min(1),
  windowId: z.string().min(1),
  planLabel: z.string().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  deltaPct: z.number().finite().positive(),
  deltaCostUsd: z.number().finite().nonnegative(),
  unpricedTokens: z.number().int().nonnegative().optional(),
  estimatedBudgetUsd: z.number().finite().nonnegative(),
  valid: z.boolean(),
  rejectReason: z.enum(['external_usage', 'outlier', 'zero_cost']).optional(),
});
export type CalibrationSample = z.infer<typeof CalibrationSample>;

export const CalibrationAnchorRecord = z.object({
  ts: z.number().int().nonnegative(),
  usedPct: z.number().finite().min(0).max(100),
  resetsAt: z.string().nullable().optional(),
  planLabel: z.string().nullable().optional(),
  isExactBoundary: z.boolean(),
  isSyntheticCycleStart: z.boolean().optional(),
});
export type CalibrationAnchorRecord = z.infer<typeof CalibrationAnchorRecord>;

export const AgentBaselineRecord = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  sessionId: z.string().nullable().optional(),
  reportId: z.string().nullable().optional(),
  lastTurnId: z.string().nullable().optional(),
  countedTurnId: z.string().nullable().optional(),
  lastRaw: z.object({
    inputTokens: z.number().finite().nonnegative(),
    cachedInputTokens: z.number().finite().nonnegative(),
    outputTokens: z.number().finite().nonnegative(),
    totalCostUsd: z.number().finite().nonnegative(),
    hasReportedCost: z.boolean().optional(),
  }),
  lastReportedCostUsd: z.number().finite().nonnegative(),
  costBaselineUnknown: z.boolean().optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type AgentBaselineRecord = z.infer<typeof AgentBaselineRecord>;

export const TelemetryState = z.object({
  verifyClaudeUsage: z.boolean().optional(),
  version: z.literal(1),
  calibrationVersion: z.number().int().nonnegative().optional(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  pricingOverrides: z.array(ModelPriceRule),
  dailyBuckets: z.record(z.string(), UsageBucket),
  hourlyBuckets: z.record(z.string(), UsageBucket),
  recentEvents: z.array(UsageEventRecord),
  quotaSnapshots: z.record(z.string(), z.array(QuotaSnapshotRecord)),
  calibrationSamples: z.record(z.string(), z.array(CalibrationSample)),
  calibrationAnchors: z.record(z.string(), CalibrationAnchorRecord).optional(),
  agentBaselines: z.record(z.string(), AgentBaselineRecord).optional(),
});
export type TelemetryState = z.infer<typeof TelemetryState>;

export function freshTelemetryState(now = 0): TelemetryState {
  return {
    version: 1,
    calibrationVersion: CURRENT_CALIBRATION_VERSION,
    revision: 0,
    updatedAt: now,
    pricingOverrides: [],
    dailyBuckets: {},
    hourlyBuckets: {},
    recentEvents: [],
    quotaSnapshots: {},
    calibrationSamples: {},
    calibrationAnchors: {},
    agentBaselines: {},
  };
}

export const UsageSeriesPoint = z.object({
  partialCost: z.boolean().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  unpricedTokens: z.number().int().nonnegative().optional(),
  key: z.string(),
  label: z.string(),
  uncachedInputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
  turns: z.number().int().nonnegative(),
  byProvider: z.record(
    z.string(),
    z.object({
      tokens: z.number().int().nonnegative(),
      costUsd: z.number().finite().nonnegative(),
    }),
  ),
});
export type UsageSeriesPoint = z.infer<typeof UsageSeriesPoint>;

export const UsageProviderBreakdown = z.object({
  partialCost: z.boolean().optional(),
  incompleteCache: z.boolean().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  provider: z.string(),
  uncachedInputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
  reportedCostUsd: z.number().finite().nonnegative(),
  cacheHitRate: z.number().finite().min(0).max(1).nullable(),
  turns: z.number().int().nonnegative(),
  sharePct: z.number().finite().min(0).max(100),
});
export type UsageProviderBreakdown = z.infer<typeof UsageProviderBreakdown>;

export const UsageModelBreakdown = UsageProviderBreakdown.extend({
  model: z.string(),
  unpricedTokens: z.number().int().nonnegative().optional(),
});
export type UsageModelBreakdown = z.infer<typeof UsageModelBreakdown>;

export const ModelQuotaShare = z.object({
  partialCost: z.boolean().optional(),
  unpricedTokens: z.number().int().nonnegative().optional(),
  provider: z.string(),
  model: z.string(),
  tokens: z.number().int().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
  estimatedQuotaPct: z.number().finite().nonnegative().nullable(),
});
export type ModelQuotaShare = z.infer<typeof ModelQuotaShare>;

export const CalibratedWindowCard = z.object({
  windowKey: z.string(),
  reportId: z.string(),
  sourceId: z.string(),
  sourceLabel: z.string(),
  accountLabel: z.string().nullable(),
  planLabel: z.string().nullable(),
  windowId: z.string(),
  windowLabel: z.string(),
  shortLabel: z.string().nullable(),
  durationSeconds: z.number().nullable(),
  usedPct: z.number(),
  remainingPct: z.number(),
  resetsAt: z.string().nullable(),
  fetchedAt: z.number(),
  estimatedBudgetUsd: z.number().nullable(),
  estimatedRemainingUsd: z.number().nullable(),
  confidence: z.enum(['none', 'low', 'medium', 'high']),
  sampleCount: z.number().int().nonnegative(),
  rejectedExternalCount: z.number().int().nonnegative(),
  lastCalibratedAt: z.number().nullable(),
  windowStartMs: z.number(),
  windowLocalCostUsd: z.number(),
  windowPartialCost: z.boolean().optional(),
  windowUnpricedTokens: z.number().int().nonnegative().optional(),
  windowLocalTokens: z.number().int().nonnegative(),
  burnRateUsdPerHour: z.number().nullable(),
  burnRatePctPerHour: z.number().nullable(),
  etaToLimitMs: z.number().nullable(),
  projectedPctAtReset: z.number().nullable(),
  externalDriftDetected: z.boolean(),
  modelShares: z.array(ModelQuotaShare),
});
export type CalibratedWindowCard = z.infer<typeof CalibratedWindowCard>;

export const UsageDashboardOutput = z.object({
  verifyClaudeUsage: z.boolean().optional(),
  pendingModels: z.array(z.string()).optional(),
  connected: z.boolean(),
  period: UsagePeriod,
  offset: z.number().int(),
  rangeLabel: z.string(),
  rangeStartMs: z.number(),
  rangeEndMs: z.number(),
  summary: z.object({
    incompleteCache: z.boolean().optional(),
    partialCost: z.boolean().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    unpricedTokens: z.number().int().nonnegative().optional(),
    uncachedInputTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    costUsd: z.number().finite().nonnegative(),
    reportedCostUsd: z.number().finite().nonnegative(),
    cacheHitRate: z.number().finite().min(0).max(1).nullable(),
    turns: z.number().int().nonnegative(),
    activeModels: z.number().int().nonnegative(),
    activeProviders: z.number().int().nonnegative(),
  }),
  series: z.array(UsageSeriesPoint),
  byProvider: z.array(UsageProviderBreakdown),
  byModel: z.array(UsageModelBreakdown),
  quotas: z.array(CalibratedWindowCard),
  availableProviders: z.array(z.string()),
  availableModels: z.array(z.string()),
  pricingOverrides: z.array(ModelPriceRule),
  lastUpdatedAt: z.number(),
  trackingSinceMs: z.number().nullable(),
});
export type UsageDashboardOutput = z.infer<typeof UsageDashboardOutput>;

export const UsageSummaryOutput = z.object({
  connected: z.boolean(),
  todayTokens: z.number().int().nonnegative(),
  todayCostUsd: z.number().finite().nonnegative(),
  maxQuotaUsedPct: z.number().nullable(),
  lastUpdatedAt: z.number(),
});
export type UsageSummaryOutput = z.infer<typeof UsageSummaryOutput>;

export function utcDayKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function utcHourKey(ts: number): string {
  const d = new Date(ts);
  const h = String(d.getUTCHours()).padStart(2, '0');
  return `${utcDayKey(ts)}T${h}`;
}

export function parseUtcHourKey(hourKey: string): number {
  const [datePart, hourPart] = hourKey.split('T');
  if (!datePart || !hourPart) return 0;
  const [y, m, d] = datePart.split('-').map(Number);
  const h = Number(hourPart);
  if (!y || !m || !d || !Number.isFinite(h)) return 0;
  return Date.UTC(y, m - 1, d, h, 0, 0, 0);
}

export function parseUtcDayKey(dayKey: string): number {
  const [y, m, d] = dayKey.split('-').map(Number);
  if (!y || !m || !d) return 0;
  return Date.UTC(y, m - 1, d, 0, 0, 0, 0);
}
