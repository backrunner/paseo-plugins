import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendUsageEvent,
  buildQuotaCards,
  buildUsageDashboard,
  matchesWindowScope,
  recordQuotaSnapshots,
} from './calibration';
import { estimateUsageCost, normalizeUsageTokens } from './pricing';
import { freshTelemetryState } from './usage-model';

test('token normalization handles inclusive Codex inputs vs exclusive Claude/Antigravity inputs', () => {
  const codex = normalizeUsageTokens('codex', {
    inputTokens: 83_254,
    cachedInputTokens: 83_046,
    outputTokens: 187,
  });
  assert.deepEqual(codex, {
    uncachedInputTokens: 208,
    cachedInputTokens: 83_046,
    outputTokens: 187,
    totalTokens: 83_441,
  });

  const claude = normalizeUsageTokens('claude', {
    inputTokens: 106,
    cachedInputTokens: 7_438_794,
    outputTokens: 90_885,
  });
  assert.deepEqual(claude, {
    uncachedInputTokens: 106,
    cachedInputTokens: 7_438_794,
    outputTokens: 90_885,
    totalTokens: 7_529_785,
  });

  const ag = normalizeUsageTokens('antigravity', {
    inputTokens: 262_429,
    cachedInputTokens: 1_303_248,
    outputTokens: 17_474,
  });
  assert.deepEqual(ag, {
    uncachedInputTokens: 262_429,
    cachedInputTokens: 1_303_248,
    outputTokens: 17_474,
    totalTokens: 1_583_151,
  });
});

test('pricing prefers SDK-reported cost, then custom overrides, then built-in defaults', () => {
  const reported = estimateUsageCost({
    provider: 'claude',
    model: 'claude-opus-5-5',
    uncachedInputTokens: 100,
    cachedInputTokens: 1_000_000,
    outputTokens: 1000,
    reportedCostUsd: 11.33,
  });
  assert.equal(reported.costSource, 'reported');
  assert.equal(reported.costUsd, 11.33);

  const custom = estimateUsageCost(
    {
      provider: 'codex',
      model: 'gpt-6.3-astra',
      uncachedInputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      outputTokens: 1_000_000,
    },
    [
      {
        id: 'custom:astra',
        match: 'gpt-6.3-astra',
        provider: 'codex',
        inputPerMillion: 4,
        cachedInputPerMillion: 0.4,
        outputPerMillion: 20,
      },
    ],
  );
  assert.equal(custom.costSource, 'estimated');
  assert.equal(custom.costUsd, 24.4);
});

test('window scope matching separates Claude Fable and Antigravity Gemini vs 3P windows', () => {
  assert.equal(
    matchesWindowScope('claude', 'weekly_model_fable', 'claude', 'claude-fable-1'),
    true,
  );
  assert.equal(
    matchesWindowScope('claude', 'weekly_model_fable', 'claude', 'claude-opus-5-5'),
    false,
  );
  assert.equal(matchesWindowScope('claude', 'five_hour', 'claude', 'claude-opus-5-5'), true);
  assert.equal(
    matchesWindowScope('antigravity', 'gemini-5h', 'antigravity', 'gemini-4-neon'),
    true,
  );
  assert.equal(
    matchesWindowScope('antigravity', 'gemini-5h', 'antigravity', 'claude-opus-5'),
    false,
  );
  assert.equal(
    matchesWindowScope('antigravity', '3p-weekly', 'antigravity', 'claude-opus-5'),
    true,
  );
  assert.equal(
    matchesWindowScope('antigravity', '3p-weekly', 'antigravity', 'gemini-4-neon'),
    false,
  );
});

test('Mode A calibration infers window API budget, filters external usage spikes, and attributes models', () => {
  const base = Date.UTC(2026, 11, 15, 10, 0, 0);
  const resetsAt = new Date(base + 4 * 3_600_000).toISOString();
  const state = freshTelemetryState(base);
  let seq = 0;
  const makeId = () => `id-${++seq}`;

  // Initial quota snapshot at 10%
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'claude:acct',
        sourceId: 'claude',
        sourceLabel: 'Claude',
        planLabel: 'Max 5x',
        fetchedAt: base,
        windowId: 'five_hour',
        windowLabel: 'Session',
        durationSeconds: 18_000,
        usedPct: 10,
        remainingPct: 90,
        resetsAt,
      },
    ],
    base,
    makeId,
  );

  // Local usage spends $6.00 across two models -> quota rises +10% (implies $60 budget)
  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 10 * 60_000,
    agentId: 'a1',
    provider: 'claude',
    model: 'claude-opus-5-5',
    uncachedInputTokens: 1000,
    cachedInputTokens: 200_000,
    outputTokens: 10_000,
    costUsd: 4.5,
    costSource: 'reported',
    mode: 'delta',
  });
  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 20 * 60_000,
    agentId: 'a2',
    provider: 'claude',
    model: 'claude-sonnet-4-5',
    uncachedInputTokens: 2000,
    cachedInputTokens: 100_000,
    outputTokens: 5_000,
    costUsd: 1.5,
    costSource: 'reported',
    mode: 'delta',
  });

  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'claude:acct',
        sourceId: 'claude',
        sourceLabel: 'Claude',
        planLabel: 'Max 5x',
        fetchedAt: base + 30 * 60_000,
        windowId: 'five_hour',
        windowLabel: 'Session',
        durationSeconds: 18_000,
        usedPct: 20,
        remainingPct: 80,
        resetsAt,
      },
    ],
    base + 30 * 60_000,
    makeId,
  );

  // Two more valid samples ($12 -> +20% = $60, $6.3 -> +10% = $63)
  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 40 * 60_000,
    agentId: 'a1',
    provider: 'claude',
    model: 'claude-opus-5-5',
    uncachedInputTokens: 1000,
    cachedInputTokens: 500_000,
    outputTokens: 20_000,
    costUsd: 12.0,
    costSource: 'reported',
    mode: 'delta',
  });
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'claude:acct',
        sourceId: 'claude',
        sourceLabel: 'Claude',
        planLabel: 'Max 5x',
        fetchedAt: base + 50 * 60_000,
        windowId: 'five_hour',
        windowLabel: 'Session',
        durationSeconds: 18_000,
        usedPct: 40,
        remainingPct: 60,
        resetsAt,
      },
    ],
    base + 50 * 60_000,
    makeId,
  );

  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 60 * 60_000,
    agentId: 'a1',
    provider: 'claude',
    model: 'claude-opus-5-5',
    uncachedInputTokens: 1000,
    cachedInputTokens: 200_000,
    outputTokens: 10_000,
    costUsd: 6.3,
    costSource: 'reported',
    mode: 'delta',
  });
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'claude:acct',
        sourceId: 'claude',
        sourceLabel: 'Claude',
        planLabel: 'Max 5x',
        fetchedAt: base + 70 * 60_000,
        windowId: 'five_hour',
        windowLabel: 'Session',
        durationSeconds: 18_000,
        usedPct: 50,
        remainingPct: 50,
        resetsAt,
      },
    ],
    base + 70 * 60_000,
    makeId,
  );

  // External usage jump: 0 local cost, yet +20% official quota -> must be rejected as external_usage!
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'claude:acct',
        sourceId: 'claude',
        sourceLabel: 'Claude',
        planLabel: 'Max 5x',
        fetchedAt: base + 80 * 60_000,
        windowId: 'five_hour',
        windowLabel: 'Session',
        durationSeconds: 18_000,
        usedPct: 70,
        remainingPct: 30,
        resetsAt,
      },
    ],
    base + 80 * 60_000,
    makeId,
  );

  const cards = buildQuotaCards(state, base + 80 * 60_000);
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  assert.equal(card.sampleCount, 3);
  assert.equal(card.rejectedExternalCount, 1);
  assert.equal(card.confidence, 'medium');
  assert.ok(card.estimatedBudgetUsd !== null);
  assert.ok(card.estimatedBudgetUsd >= 59 && card.estimatedBudgetUsd <= 64);
  assert.equal(card.externalDriftDetected, true);
  assert.equal(card.modelShares.length, 2);
  assert.equal(card.modelShares[0]!.model, 'claude-opus-5-5');
  assert.ok((card.modelShares[0]!.estimatedQuotaPct ?? 0) > 30);
});

test('dashboard aggregates Day / Week / Month with local timezone alignment and filters', () => {
  // 2026-12-15 01:30 UTC+8 = 2026-12-14 17:30 UTC
  const tsUtc8Day15 = Date.UTC(2026, 11, 14, 17, 30, 0);
  const nowUtc = Date.UTC(2026, 11, 15, 6, 0, 0); // 14:00 UTC+8 on Dec 15
  const state = freshTelemetryState(tsUtc8Day15);

  appendUsageEvent(state, {
    id: 'e1',
    ts: tsUtc8Day15,
    agentId: 'a1',
    provider: 'codex',
    model: 'gpt-6.3-astra',
    uncachedInputTokens: 10_000,
    cachedInputTokens: 90_000,
    outputTokens: 2_000,
    costUsd: 0.08,
    costSource: 'estimated',
    mode: 'step',
  });
  appendUsageEvent(state, {
    id: 'e2',
    ts: nowUtc - 10 * 60_000,
    agentId: 'a2',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    uncachedInputTokens: 50_000,
    cachedInputTokens: 150_000,
    outputTokens: 5_000,
    costUsd: 0.19,
    costSource: 'estimated',
    mode: 'delta',
  });

  // In UTC+8 (tzOffsetMinutes = -480), BOTH events belong to local 2026-12-15!
  const day = buildUsageDashboard(
    state,
    { connected: true, period: 'day', offset: 0, tzOffsetMinutes: -480 },
    nowUtc,
  );
  assert.equal(day.rangeLabel, '2026-12-15');
  assert.equal(day.series.length, 24);
  assert.equal(day.summary.totalTokens, 307_000);
  assert.equal(day.summary.costUsd, 0.27);
  assert.equal(day.byProvider.length, 2);

  // Filter to codex only
  const codexOnly = buildUsageDashboard(
    state,
    { connected: true, period: 'day', offset: 0, provider: 'codex', tzOffsetMinutes: -480 },
    nowUtc,
  );
  assert.equal(codexOnly.summary.totalTokens, 102_000);
  assert.equal(codexOnly.byModel.length, 1);
  assert.equal(codexOnly.byModel[0]!.model, 'gpt-6.3-astra');

  // Week & Month buckets
  const week = buildUsageDashboard(
    state,
    { connected: true, period: 'week', offset: 0, tzOffsetMinutes: -480 },
    nowUtc,
  );
  assert.equal(week.series.length, 7);
  assert.equal(week.summary.totalTokens, 307_000);

  const month = buildUsageDashboard(
    state,
    { connected: true, period: 'month', offset: 0, tzOffsetMinutes: -480 },
    nowUtc,
  );
  assert.equal(month.series.length, 31);
  assert.equal(month.summary.totalTokens, 307_000);
});

test('unpriced usage stays distinct from a zero price, including mixed model buckets', () => {
  const now = Date.UTC(2026, 11, 14, 10);
  const state = freshTelemetryState(now);
  for (const [index, costSource] of (['unpriced', 'estimated', 'unpriced'] as const).entries()) {
    appendUsageEvent(state, {
      id: String(index),
      ts: now,
      agentId: 'a',
      provider: 'demo',
      model: 'small',
      uncachedInputTokens: 10,
      cachedInputTokens: 20,
      outputTokens: 3,
      costUsd: 0,
      costSource,
      mode: 'step',
    });
  }
  const dash = buildUsageDashboard(state, { period: 'day', connected: true }, now);
  assert.equal(dash.summary.totalTokens, 99);
  assert.equal(dash.summary.unpricedTokens, 66);
  assert.equal(dash.series[10]?.unpricedTokens, 66);
  assert.equal(dash.byModel[0]?.unpricedTokens, 66);
});
