import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendUsageEvent,
  buildQuotaCards,
  buildUsageDashboard,
  matchesWindowScope,
  migrateCalibrationState,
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

test('unchanged integer-% quota polls preserve spend between 1% ticks and cancel quantization noise', () => {
  const base = Date.UTC(2026, 11, 15, 0, 0, 0);
  const resetsAt = new Date(base + 6 * 86_400_000).toISOString();
  const state = freshTelemetryState(base);
  let seq = 0;
  const makeId = () => `q-${++seq}`;
  const trueBudget = 2000; // $20.00 per 1%

  // Start at exact 0% boundary
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'codex:pro',
        sourceId: 'codex',
        sourceLabel: 'Codex',
        planLabel: 'pro',
        fetchedAt: base,
        windowId: 'weekly',
        windowLabel: 'Weekly',
        durationSeconds: 604_800,
        usedPct: 0,
        remainingPct: 100,
        resetsAt,
      },
    ],
    base,
    makeId,
  );

  // Spend $4.50 every 5 minutes across 45 steps ($202.50 total => 10.125%, integer reading 0..10%).
  // 4 out of every 5 quota polls report an UNCHANGED integer percentage!
  let cumulativeCost = 0;
  let now = base;
  for (let step = 1; step <= 45; step++) {
    now += 5 * 60_000;
    appendUsageEvent(state, {
      id: makeId(),
      ts: now - 30_000,
      agentId: 'codex-1',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      uncachedInputTokens: 10_000,
      cachedInputTokens: 500_000,
      outputTokens: 100_000,
      costUsd: 4.5,
      costSource: 'estimated',
      mode: 'step',
    });
    cumulativeCost += 4.5;
    const integerPct = Math.floor((cumulativeCost / trueBudget) * 100);
    recordQuotaSnapshots(
      state,
      [
        {
          reportId: 'codex:pro',
          sourceId: 'codex',
          sourceLabel: 'Codex',
          planLabel: 'pro',
          fetchedAt: now,
          windowId: 'weekly',
          windowLabel: 'Weekly',
          durationSeconds: 604_800,
          usedPct: integerPct,
          remainingPct: 100 - integerPct,
          resetsAt,
        },
      ],
      now,
      makeId,
    );
  }

  const [card] = buildQuotaCards(state, now);
  assert.ok(card);
  assert.equal(card.usedPct, 10);
  assert.equal(card.rejectedExternalCount, 0);
  assert.ok(card.estimatedBudgetUsd !== null);
  // True budget is $2000; telescoping ratio-of-sums keeps estimate within ~2% despite 4/5 unchanged polls
  assert.ok(
    card.estimatedBudgetUsd >= 1950 && card.estimatedBudgetUsd <= 2050,
    `expected ~$2000, got ${card.estimatedBudgetUsd}`,
  );
});

test('unpriced model usage is marked zero_cost without poisoning budget or triggering false external drift', () => {
  const base = Date.UTC(2026, 11, 15, 8, 0, 0);
  const resetsAt = new Date(base + 4 * 3_600_000).toISOString();
  const state = freshTelemetryState(base);
  let seq = 0;
  const makeId = () => `u-${++seq}`;

  const poll = (ts: number, pct: number) =>
    recordQuotaSnapshots(
      state,
      [
        {
          reportId: 'codex:acct',
          sourceId: 'codex',
          sourceLabel: 'Codex',
          fetchedAt: ts,
          windowId: 'five_hour',
          windowLabel: '5 hours',
          durationSeconds: 18_000,
          usedPct: pct,
          remainingPct: 100 - pct,
          resetsAt,
        },
      ],
      ts,
      makeId,
    );

  poll(base, 0);
  // First 10%: pure priced model spending $10 => $100 budget
  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 5 * 60_000,
    agentId: 'a1',
    provider: 'codex',
    model: 'gpt-6.3-astra',
    uncachedInputTokens: 100_000,
    cachedInputTokens: 0,
    outputTokens: 230_000,
    costUsd: 10,
    costSource: 'estimated',
    mode: 'step',
  });
  poll(base + 10 * 60_000, 10);

  // Next +30% (10% -> 40%): tiny $0.50 priced turn mixed with 10M unpriced tokens
  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 15 * 60_000,
    agentId: 'a1',
    provider: 'codex',
    model: 'gpt-6.3-astra',
    uncachedInputTokens: 10_000,
    cachedInputTokens: 0,
    outputTokens: 10_000,
    costUsd: 0.5,
    costSource: 'estimated',
    mode: 'step',
  });
  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 20 * 60_000,
    agentId: 'a2',
    provider: 'codex',
    model: 'brand-new-unpriced-model',
    uncachedInputTokens: 2_000_000,
    cachedInputTokens: 7_000_000,
    outputTokens: 1_000_000,
    costUsd: 0,
    costSource: 'unpriced',
    mode: 'step',
  });
  poll(base + 25 * 60_000, 40);

  const [card] = buildQuotaCards(state, base + 25 * 60_000);
  assert.ok(card);
  // Unpriced interval was rejected as zero_cost, preserving the $100 estimate and 0 external rejections
  assert.equal(card.estimatedBudgetUsd, 100);
  assert.equal(card.rejectedExternalCount, 0);
  assert.equal(card.externalDriftDetected, false);
});

test('multi-account reportId isolation, provider aliases, and model-scoped windows prevent cross-attribution', () => {
  assert.equal(
    matchesWindowScope('codex', 'gpt-5.3-codex-spark:five_hour', 'codex', 'gpt-5.3-codex-spark'),
    true,
  );
  assert.equal(
    matchesWindowScope('codex', 'gpt-5.3-codex-spark:five_hour', 'codex', 'gpt-6.3-astra'),
    false,
  );
  assert.equal(matchesWindowScope('github-copilot', 'monthly', 'copilot', 'gpt-5.4'), true);
  assert.equal(matchesWindowScope('zai', 'five_hour', 'glm-acp-agent', 'glm-5'), true);

  const base = Date.UTC(2026, 11, 15, 12, 0, 0);
  const resetsAt = new Date(base + 6 * 86_400_000).toISOString();
  const state = freshTelemetryState(base);
  let seq = 0;
  const makeId = () => `m-${++seq}`;

  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'codex:acct-small',
        sourceId: 'codex',
        sourceLabel: 'Codex',
        accountLabel: 'small',
        fetchedAt: base,
        windowId: 'weekly',
        windowLabel: 'Weekly',
        durationSeconds: 604_800,
        usedPct: 0,
        remainingPct: 100,
        resetsAt,
      },
      {
        reportId: 'codex:acct-large',
        sourceId: 'codex',
        sourceLabel: 'Codex',
        accountLabel: 'large',
        fetchedAt: base,
        windowId: 'weekly',
        windowLabel: 'Weekly',
        durationSeconds: 604_800,
        usedPct: 0,
        remainingPct: 100,
        resetsAt,
      },
    ],
    base,
    makeId,
  );

  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 10 * 60_000,
    agentId: 'agent-small',
    reportId: 'codex:acct-small',
    provider: 'codex',
    model: 'gpt-6.3-astra',
    uncachedInputTokens: 50_000,
    cachedInputTokens: 0,
    outputTokens: 50_000,
    costUsd: 20,
    costSource: 'estimated',
    mode: 'step',
  });
  appendUsageEvent(state, {
    id: makeId(),
    ts: base + 10 * 60_000,
    agentId: 'agent-large',
    reportId: 'codex:acct-large',
    provider: 'codex',
    model: 'gpt-6.3-astra',
    uncachedInputTokens: 500_000,
    cachedInputTokens: 0,
    outputTokens: 500_000,
    costUsd: 200,
    costSource: 'estimated',
    mode: 'step',
  });

  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'codex:acct-small',
        sourceId: 'codex',
        sourceLabel: 'Codex',
        accountLabel: 'small',
        fetchedAt: base + 20 * 60_000,
        windowId: 'weekly',
        windowLabel: 'Weekly',
        durationSeconds: 604_800,
        usedPct: 10,
        remainingPct: 90,
        resetsAt,
      },
      {
        reportId: 'codex:acct-large',
        sourceId: 'codex',
        sourceLabel: 'Codex',
        accountLabel: 'large',
        fetchedAt: base + 20 * 60_000,
        windowId: 'weekly',
        windowLabel: 'Weekly',
        durationSeconds: 604_800,
        usedPct: 10,
        remainingPct: 90,
        resetsAt,
      },
    ],
    base + 20 * 60_000,
    makeId,
  );

  const cards = buildQuotaCards(state, base + 20 * 60_000);
  const small = cards.find((c) => c.reportId === 'codex:acct-small')!;
  const large = cards.find((c) => c.reportId === 'codex:acct-large')!;
  assert.equal(small.estimatedBudgetUsd, 200);
  assert.equal(small.windowLocalCostUsd, 20);
  assert.equal(large.estimatedBudgetUsd, 2000);
  assert.equal(large.windowLocalCostUsd, 200);
});

test('weekly cards backfill evicted recentEvents from 45-day hourlyBuckets and decay idle plateau burn rate', () => {
  const weekStart = Date.UTC(2026, 11, 10, 0, 0, 0);
  const resetsAt = new Date(weekStart + 7 * 86_400_000).toISOString();
  const state = freshTelemetryState(weekStart);
  let seq = 0;
  const makeId = () => `w-${++seq}`;

  const poll = (ts: number, pct: number) =>
    recordQuotaSnapshots(
      state,
      [
        {
          reportId: 'codex:acct',
          sourceId: 'codex',
          sourceLabel: 'Codex',
          fetchedAt: ts,
          windowId: 'weekly',
          windowLabel: 'Weekly',
          durationSeconds: 604_800,
          usedPct: pct,
          remainingPct: 100 - pct,
          resetsAt,
        },
      ],
      ts,
      makeId,
    );

  poll(weekStart, 0);
  // Day 1: spend $500 => +25% ($2000 budget)
  appendUsageEvent(state, {
    id: makeId(),
    ts: weekStart + 2 * 3_600_000,
    agentId: 'a1',
    provider: 'codex',
    model: 'gpt-6.3-astra',
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 10_000_000,
    outputTokens: 10_000_000,
    costUsd: 500,
    costSource: 'estimated',
    mode: 'step',
  });
  poll(weekStart + 4 * 3_600_000, 25);

  // Day 2: spend another $500 => +25% (total 50%)
  appendUsageEvent(state, {
    id: makeId(),
    ts: weekStart + 26 * 3_600_000,
    agentId: 'a1',
    provider: 'codex',
    model: 'gpt-6.3-astra',
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 10_000_000,
    outputTokens: 10_000_000,
    costUsd: 500,
    costSource: 'estimated',
    mode: 'step',
  });
  poll(weekStart + 28 * 3_600_000, 50);

  // Simulate ring-buffer eviction of Day 1 event from `recentEvents` (while `hourlyBuckets` retains it!)
  state.recentEvents = state.recentEvents.slice(1);

  // Days 3 & 4: completely idle at 50%
  const checkNow = weekStart + 4 * 86_400_000;
  poll(checkNow, 50);

  const [card] = buildQuotaCards(state, checkNow);
  assert.ok(card);
  assert.equal(card.estimatedBudgetUsd, 2000);
  // Full $1000 across Day 1 + Day 2 is preserved via hourlyBuckets backfill -> no false external drift!
  assert.equal(card.windowLocalCostUsd, 1000);
  assert.equal(card.externalDriftDetected, false);
  // Idle for >24 hours -> diurnal burn rate decays to 0, no false exhaustion ETA!
  assert.equal(card.burnRatePctPerHour, 0);
  assert.equal(card.etaToLimitMs, null);
});

test('plan upgrades reset tier scoping and v1 -> v2 migration heals poisoned calibration samples', () => {
  const base = Date.UTC(2026, 11, 15, 0, 0, 0);
  const resetsAt = new Date(base + 5 * 3_600_000).toISOString();
  const state = freshTelemetryState(base);
  let seq = 0;
  const makeId = () => `p-${++seq}`;

  // 3 samples on Claude Pro ($12 budget: $1.20 -> +10% x3)
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'claude:acct',
        sourceId: 'claude',
        sourceLabel: 'Claude',
        planLabel: 'Pro',
        fetchedAt: base,
        windowId: 'five_hour',
        windowLabel: 'Session',
        durationSeconds: 18_000,
        usedPct: 0,
        remainingPct: 100,
        resetsAt,
      },
    ],
    base,
    makeId,
  );
  for (let i = 1; i <= 3; i++) {
    appendUsageEvent(state, {
      id: makeId(),
      ts: base + i * 10 * 60_000 - 60_000,
      agentId: 'c1',
      provider: 'claude',
      model: 'claude-fable-5-2',
      uncachedInputTokens: 1000,
      cachedInputTokens: 100_000,
      outputTokens: 5000,
      costUsd: 1.2,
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
          planLabel: 'Pro',
          fetchedAt: base + i * 10 * 60_000,
          windowId: 'five_hour',
          windowLabel: 'Session',
          durationSeconds: 18_000,
          usedPct: i * 10,
          remainingPct: 100 - i * 10,
          resetsAt,
        },
      ],
      base + i * 10 * 60_000,
      makeId,
    );
  }
  assert.equal(buildQuotaCards(state, base + 30 * 60_000)[0]!.estimatedBudgetUsd, 12);

  // Upgrade to Max 20x ($240 budget, 20x higher -> must NOT be rejected as 4x outlier!)
  const upgradeTs = base + 40 * 60_000;
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'claude:acct',
        sourceId: 'claude',
        sourceLabel: 'Claude',
        planLabel: 'Max 20x',
        fetchedAt: upgradeTs,
        windowId: 'five_hour',
        windowLabel: 'Session',
        durationSeconds: 18_000,
        usedPct: 5,
        remainingPct: 95,
        resetsAt,
      },
    ],
    upgradeTs,
    makeId,
  );
  appendUsageEvent(state, {
    id: makeId(),
    ts: upgradeTs + 5 * 60_000,
    agentId: 'c1',
    provider: 'claude',
    model: 'claude-fable-5-2',
    uncachedInputTokens: 10_000,
    cachedInputTokens: 2_000_000,
    outputTokens: 50_000,
    costUsd: 24,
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
        planLabel: 'Max 20x',
        fetchedAt: upgradeTs + 10 * 60_000,
        windowId: 'five_hour',
        windowLabel: 'Session',
        durationSeconds: 18_000,
        usedPct: 15,
        remainingPct: 85,
        resetsAt,
      },
    ],
    upgradeTs + 10 * 60_000,
    makeId,
  );
  assert.equal(buildQuotaCards(state, upgradeTs + 10 * 60_000)[0]!.estimatedBudgetUsd, 240);

  // Verify v1 -> v2 migration rebuilds poisoned v1 samples from stored snapshots & events
  delete state.calibrationVersion;
  state.calibrationSamples['claude:acct::five_hour'] = [
    {
      id: 'poisoned',
      ts: upgradeTs + 10 * 60_000,
      fromTs: upgradeTs,
      reportId: 'claude:acct',
      sourceId: 'claude',
      windowId: 'five_hour',
      deltaPct: 2,
      deltaCostUsd: 60,
      estimatedBudgetUsd: 3000,
      valid: true,
    },
  ];
  migrateCalibrationState(state, upgradeTs + 10 * 60_000, makeId);
  assert.equal(state.calibrationVersion, 2);
  assert.equal(buildQuotaCards(state, upgradeTs + 10 * 60_000)[0]!.estimatedBudgetUsd, 240);
});
