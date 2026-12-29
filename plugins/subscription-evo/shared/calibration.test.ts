import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendUsageEvent,
  buildQuotaCards,
  buildUsageDashboard,
  hasSettleableCalibrations,
  matchesWindowScope,
  migrateCalibrationState,
  pruneTelemetryState,
  recordQuotaSnapshots,
  settleDeferredCalibrations,
} from './calibration';
import { estimateUsageCost, normalizeUsageTokens } from './pricing';
import { CURRENT_CALIBRATION_VERSION, freshTelemetryState } from './usage-model';

function weeklyFixture() {
  const base = Date.UTC(2026, 11, 29, 8);
  const state = freshTelemetryState(base);
  const key = 'codex:acct::weekly';
  let seq = 0;
  const makeId = () => `w-${++seq}`;
  const spend = (sec: number, costUsd: number) =>
    appendUsageEvent(state, {
      id: makeId(),
      agentId: 'a',
      provider: 'codex',
      model: 'gpt-5.4',
      ts: base + sec * 1000,
      mode: 'step',
      costSource: 'estimated',
      costUsd,
      uncachedInputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 100,
    });
  const poll = (sec: number, usedPct: number, start = base) => {
    const ts = base + sec * 1000;
    return recordQuotaSnapshots(
      state,
      [
        {
          reportId: 'codex:acct',
          sourceId: 'codex',
          sourceLabel: 'Codex',
          windowId: 'weekly',
          windowLabel: 'Weekly',
          durationSeconds: 604800,
          resetsAt: new Date(start + 604800000).toISOString(),
          fetchedAt: ts,
          usedPct,
          remainingPct: 100 - usedPct,
        },
      ],
      ts,
      makeId,
    );
  };
  const card = () => buildQuotaCards(state, state.updatedAt)[0]!;
  return { state, key, base, poll, spend, card };
}

test('a same-cycle dip and rebound keep all spend since the last real tick', () => {
  const { state, key, base, poll, spend, card } = weeklyFixture();
  poll(0, 0);
  for (let i = 1; i <= 3; i++) {
    spend(i * 600 - 1, 15);
    poll(i * 600, i);
  }
  assert.equal(card().estimatedBudgetUsd, 1500);
  poll(1810, 0);
  assert.equal(card().usedPct, 0); // The card still shows the provider reading.
  assert.equal(hasSettleableCalibrations(state), false);
  spend(1811, 0.06);
  assert.equal(poll(1812, 3), 0);
  assert.equal(hasSettleableCalibrations(state), false);
  spend(2000, 4);
  poll(2050, 2);
  poll(2051, 3);
  spend(2399, 10.94);
  poll(2400, 4);
  const samples = state.calibrationSamples[key]!;
  assert.equal(samples.length, 4);
  assert.equal(samples.at(-1)!.fromTs, base + 1800_000);
  assert.equal(samples.at(-1)!.deltaCostUsd, 15);
  assert.equal(card().estimatedBudgetUsd, 1500);
  assert.equal(card().rejectedExternalCount, 0);
  // A real new cycle can immediately calibrate from zero.
  poll(604800, 0, base + 604800000);
  spend(604899, 15);
  assert.equal(poll(604900, 1, base + 604800000), 1);
  assert.equal(card().estimatedBudgetUsd, 1500);
});

test('a multi-step rebound does not imply a new budget or an hourly burst', () => {
  const { state, key, poll, spend, card } = weeklyFixture();
  poll(0, 0);
  for (let i = 1; i <= 3; i++) {
    spend(i * 600 - 1, 30);
    poll(i * 600, i * 2);
  }
  poll(1810, 0);
  for (let i = 1; i <= 3; i++) {
    spend(1809 + i * 2, 0.06);
    poll(1810 + i * 2, i * 2);
  }
  spend(2399, 14.82);
  poll(2400, 7);
  assert.equal(card().estimatedBudgetUsd, 1500);
  assert.equal(state.calibrationSamples[key]!.length, 4);
  poll(86400 + 1810, 7);
  assert.equal(card().burnRatePctPerHour, 0.04);
});

test('a sustained lower reading can establish a new baseline within a cycle', () => {
  const { state, key, poll, spend, card } = weeklyFixture();
  poll(0, 32);
  poll(300, 20);
  assert.equal(state.calibrationAnchors?.[key]?.usedPct, 32);
  poll(3900, 20);
  assert.equal(state.calibrationAnchors?.[key]?.usedPct, 20);
  spend(4000, 4);
  poll(4200, 22);
  assert.equal(card().estimatedBudgetUsd, 200);
});

test('an unusually large third reading does not dominate the first two observations', () => {
  const { poll, spend, card } = weeklyFixture();
  poll(0, 0);
  spend(100, 2);
  poll(200, 2);
  spend(300, 2);
  poll(400, 4);
  spend(500, 0.5);
  poll(600, 29);
  assert.equal(card().estimatedBudgetUsd, 100);
  assert.equal(card().sampleCount, 2);
  assert.equal(card().rejectedExternalCount, 1);
});

test('rejected positive-cost spikes cannot set their own baseline or displace good samples', () => {
  for (const [cost, reason] of [
    [0.5, 'external_usage'],
    [250, 'outlier'],
  ] as const) {
    const { state, key, poll, spend, card } = weeklyFixture();
    poll(0, 0);
    for (let i = 1; i <= 8; i++) {
      spend(i * 300 - 1, 2);
      poll(i * 300, i * 2);
    }
    spend(2699, cost);
    poll(2700, 41);
    assert.equal(state.calibrationSamples[key]!.at(-1)!.rejectReason, reason);
    assert.equal(card().estimatedBudgetUsd, 100);
    assert.equal(card().estimatedRemainingUsd, 59);
    assert.equal(card().sampleCount, 8);
    assert.equal(card().rejectedExternalCount, reason === 'external_usage' ? 1 : 0);
    assert.equal(card().externalDriftDetected, reason === 'external_usage');
    spend(2999, 2);
    poll(3000, 43);
    assert.equal(card().estimatedBudgetUsd, 100);
  }
});

test('legacy rejected rebounds at separate boundaries do not look like a tier change', () => {
  const { state, key, base, poll, spend, card } = weeklyFixture();
  poll(0, 0);
  for (let i = 1; i <= 4; i++) {
    spend(i * 600 - 1, 15);
    poll(i * 600, i);
  }
  const samples = state.calibrationSamples[key]!;
  const last = samples.at(-1)!;
  for (let i = 0; i < 32; i++) {
    const fromTs = base + (2410 + i * 10) * 1000;
    samples.push({
      ...last,
      id: 'legacy-' + i,
      fromTs,
      ts: fromTs + 2000,
      deltaPct: 3,
      deltaCostUsd: 0.06,
      estimatedBudgetUsd: 2,
      valid: false,
      rejectReason: 'external_usage',
    });
  }
  assert.equal(card().estimatedBudgetUsd, 1500);
  assert.equal(card().sampleCount, 4);
  assert.equal(card().rejectedExternalCount, 32);
});

test('confirmed changes stay active as new samples arrive, including previously rejected ratios', () => {
  for (const nextBudget of [10, 50, 200, 1000]) {
    const { state, key, poll, spend, card } = weeklyFixture();
    poll(0, 0);
    for (let i = 1; i <= 12; i++) {
      spend(i * 300 - 1, (i <= 4 ? 100 : nextBudget) * 0.04);
      poll(i * 300, i * 4);
      if (i >= 7) {
        assert.equal(card().estimatedBudgetUsd, nextBudget, `new budget ${nextBudget}, tick ${i}`);
        assert.equal(card().sampleCount, i - 4);
      }
      if (i >= 8) assert.equal(state.calibrationSamples[key]!.at(-1)!.valid, true);
    }
  }
});

test('a first poll mid-cycle cannot infer earlier tracking from the start of a bucket', () => {
  const { state, base, poll, spend, card } = weeklyFixture();
  // A different provider was already being tracked before this cycle.
  appendUsageEvent(state, {
    id: 'earlier',
    ts: base - 86400000,
    agentId: 'other',
    provider: 'claude',
    model: 'claude-opus-5-5',
    uncachedInputTokens: 200,
    cachedInputTokens: 0,
    outputTokens: 100,
    costSource: 'reported',
    costUsd: 1,
    mode: 'delta',
  });
  spend(6300, 2);
  assert.equal(poll(7200, 52), 0);
  assert.equal(card().estimatedBudgetUsd, null);
  assert.equal(Object.keys(state.calibrationSamples).length, 0);
  spend(8400, 4);
  poll(9000, 54);
  assert.equal(card().estimatedBudgetUsd, 200);
});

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
  assert.equal(state.calibrationVersion, CURRENT_CALIBRATION_VERSION);
  assert.equal(buildQuotaCards(state, upgradeTs + 10 * 60_000)[0]!.estimatedBudgetUsd, 240);
});

test('manual-refresh sparse 5h cycles calibrate from cycle start without fabricating cold-start or idle rejects', () => {
  const day1 = Date.UTC(2026, 11, 14, 18, 0, 0);
  const state = freshTelemetryState(day1);
  let seq = 0;
  const makeId = () => `sp-${++seq}`;

  // Cold start: first-ever snapshot mid-cycle (24% already used before Paseo tracked anything) -> NO sample
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'antigravity:acct',
        sourceId: 'antigravity',
        sourceLabel: 'Antigravity',
        fetchedAt: day1,
        windowId: 'gemini-5h',
        windowLabel: 'Gemini · 5h',
        durationSeconds: 18_000,
        usedPct: 24.161,
        remainingPct: 75.839,
        resetsAt: new Date(day1 + 2 * 60_000).toISOString(),
      },
    ],
    day1,
    makeId,
  );
  assert.equal(buildQuotaCards(state, day1)[0]!.estimatedBudgetUsd, null);
  assert.equal(buildQuotaCards(state, day1)[0]!.rejectedExternalCount, 0);

  // Cycle 2 (next day): user only used Antigravity externally ($0 local spend) -> NO false external reject
  const day2Start = day1 + 20 * 3_600_000;
  const day2Snap = day2Start + 3_600_000;
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'antigravity:acct',
        sourceId: 'antigravity',
        sourceLabel: 'Antigravity',
        fetchedAt: day2Snap,
        windowId: 'gemini-5h',
        windowLabel: 'Gemini · 5h',
        durationSeconds: 18_000,
        usedPct: 5.5,
        remainingPct: 94.5,
        resetsAt: new Date(day2Start + 5 * 3_600_000).toISOString(),
      },
    ],
    day2Snap,
    makeId,
  );
  assert.equal(buildQuotaCards(state, day2Snap)[0]!.estimatedBudgetUsd, null);
  assert.equal(buildQuotaCards(state, day2Snap)[0]!.rejectedExternalCount, 0);

  // Cycle 3 & Cycle 4: 1 manual refresh per 5h cycle with local spend ($21 -> 6%, $28 -> 8% => $350 budget)
  for (const [offsetHours, cost, pct] of [
    [30, 21, 6.0],
    [40, 28, 8.0],
  ] as const) {
    const cycleStart = day1 + offsetHours * 3_600_000;
    const snapTs = cycleStart + 90 * 60_000;
    appendUsageEvent(state, {
      id: makeId(),
      ts: cycleStart + 60 * 60_000,
      startedAt: cycleStart + 10 * 60_000,
      agentId: 'ag-1',
      provider: 'antigravity',
      model: 'gemini-4-neon',
      uncachedInputTokens: 500_000,
      cachedInputTokens: 10_000_000,
      outputTokens: 100_000,
      costUsd: cost,
      costSource: 'estimated',
      mode: 'delta',
    });
    recordQuotaSnapshots(
      state,
      [
        {
          reportId: 'antigravity:acct',
          sourceId: 'antigravity',
          sourceLabel: 'Antigravity',
          fetchedAt: snapTs,
          windowId: 'gemini-5h',
          windowLabel: 'Gemini · 5h',
          durationSeconds: 18_000,
          usedPct: pct,
          remainingPct: 100 - pct,
          resetsAt: new Date(cycleStart + 5 * 3_600_000).toISOString(),
        },
      ],
      snapTs,
      makeId,
    );
  }

  const [card] = buildQuotaCards(state, day1 + 42 * 3_600_000);
  assert.ok(card);
  assert.equal(card.sampleCount, 2);
  assert.equal(card.estimatedBudgetUsd, 350);
  assert.equal(card.rejectedExternalCount, 0);
});

test('deferred manual refreshes settle >5m later despite newer in-flight turns and coalesce straddling turns', () => {
  const base = Date.UTC(2026, 11, 19, 18, 0, 0);
  const resetsAt = new Date(base + 5 * 3_600_000).toISOString();
  const state = freshTelemetryState(base);
  let seq = 0;
  const makeId = () => `df-${++seq}`;

  const pushSnap = (
    ts: number,
    usedPct: number,
    inFlight: { provider: string; model: string; sinceTs: number }[],
  ) =>
    recordQuotaSnapshots(
      state,
      [
        {
          reportId: 'antigravity:acct',
          sourceId: 'antigravity',
          sourceLabel: 'Antigravity',
          fetchedAt: ts,
          windowId: 'gemini-5h',
          windowLabel: 'Gemini · 5h',
          durationSeconds: 18_000,
          usedPct,
          remainingPct: 100 - usedPct,
          resetsAt,
        },
      ],
      ts,
      makeId,
      { inFlight },
    );

  // Initial anchor at 0%
  pushSnap(base, 0, []);

  // Long turn A runs 18:05 -> 19:15 ($14), shorter turn B runs 18:10 -> 18:40 ($14)
  const turnA = { provider: 'antigravity', model: 'gemini-4-carbon', sinceTs: base + 5 * 60_000 };
  appendUsageEvent(state, {
    id: makeId(),
    startedAt: base + 10 * 60_000,
    ts: base + 40 * 60_000,
    agentId: 'ag-b',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    uncachedInputTokens: 400_000,
    cachedInputTokens: 8_000_000,
    outputTokens: 80_000,
    costUsd: 14,
    costSource: 'estimated',
    mode: 'delta',
  });

  // Two manual refreshes while turn A is still in-flight (18:50 and 19:05)
  pushSnap(base + 50 * 60_000, 6.0, [turnA]);
  pushSnap(base + 65 * 60_000, 7.5, [turnA]);
  assert.equal(state.calibrationSamples['antigravity:acct::gemini-5h']?.length ?? 0, 0);

  // At 19:10, a brand-new turn C starts (AFTER 19:05!). At 19:15 (10 min > 5 min after 19:05!), turn A ends.
  const turnC = { provider: 'antigravity', model: 'gemini-4-neon', sinceTs: base + 70 * 60_000 };
  appendUsageEvent(state, {
    id: makeId(),
    startedAt: base + 5 * 60_000,
    ts: base + 75 * 60_000,
    agentId: 'ag-a',
    provider: 'antigravity',
    model: 'gemini-4-carbon',
    uncachedInputTokens: 400_000,
    cachedInputTokens: 8_000_000,
    outputTokens: 80_000,
    costUsd: 14,
    costSource: 'estimated',
    mode: 'delta',
  });

  // Manual refresh #3 at 19:20 while turn C is running -> 19:20 is blocked by turn C,
  // but 19:05 is NOT blocked by turn C and settles cleanly (coalescing straddled 18:50 into 19:05)!
  pushSnap(base + 80 * 60_000, 8.2, [turnC]);
  const samples = state.calibrationSamples['antigravity:acct::gemini-5h'] ?? [];
  assert.equal(samples.length, 1);
  assert.equal(samples[0]!.ts, base + 65 * 60_000);
  assert.equal(samples[0]!.deltaPct, 7.5);
  // Turn B ($14) + 60/70 of Turn A ($12) = $26 across 7.5% => ~$346.67
  assert.ok(samples[0]!.estimatedBudgetUsd > 340 && samples[0]!.estimatedBudgetUsd < 355);

  // When turn C ends at 19:35 (15m after 19:20) and another refresh arrives, settlement continues smoothly
  const settled = settleDeferredCalibrations(state, base + 95 * 60_000, makeId, { inFlight: [] });
  assert.equal(settled, 0); // 8.2 - 7.5 = 0.7 < 1.0, waits for next refresh or cycle end
});

test('fractional manual refreshes provide cold-start provisional estimate and end-of-cycle flush', () => {
  const base = Date.UTC(2026, 11, 19, 10, 0, 0);
  const resets1 = new Date(base + 5 * 3_600_000).toISOString();
  const state = freshTelemetryState(base);
  let seq = 0;
  const makeId = () => `fr-${++seq}`;

  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'antigravity:acct',
        sourceId: 'antigravity',
        sourceLabel: 'Antigravity',
        fetchedAt: base,
        windowId: 'gemini-5h',
        windowLabel: 'Gemini · 5h',
        durationSeconds: 18_000,
        usedPct: 10.0,
        remainingPct: 90.0,
        resetsAt: resets1,
      },
    ],
    base,
    makeId,
  );

  // Spend $2.59 -> +0.740% (< 1.0% committed threshold, >= 0.25% provisional threshold)
  appendUsageEvent(state, {
    id: makeId(),
    startedAt: base + 5 * 60_000,
    ts: base + 10 * 60_000,
    agentId: 'ag-1',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    uncachedInputTokens: 100_000,
    cachedInputTokens: 2_000_000,
    outputTokens: 20_000,
    costUsd: 2.59,
    costSource: 'estimated',
    mode: 'delta',
  });
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'antigravity:acct',
        sourceId: 'antigravity',
        sourceLabel: 'Antigravity',
        fetchedAt: base + 15 * 60_000,
        windowId: 'gemini-5h',
        windowLabel: 'Gemini · 5h',
        durationSeconds: 18_000,
        usedPct: 10.74,
        remainingPct: 89.26,
        resetsAt: resets1,
      },
    ],
    base + 15 * 60_000,
    makeId,
  );

  // No committed sample yet (avoids fragmenting single ticks), but provisional estimate is immediately shown!
  assert.equal(state.calibrationSamples['antigravity:acct::gemini-5h']?.length ?? 0, 0);
  const [provisionalCard] = buildQuotaCards(state, base + 15 * 60_000);
  assert.ok(provisionalCard);
  assert.equal(provisionalCard.estimatedBudgetUsd, 350);
  assert.equal(provisionalCard.confidence, 'low');
  assert.equal(provisionalCard.sampleCount, 1);

  // When a new 5h cycle arrives later, the finished cycle's 0.74% fractional delta flushes as a real sample
  const cycle2 = base + 6 * 3_600_000;
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'antigravity:acct',
        sourceId: 'antigravity',
        sourceLabel: 'Antigravity',
        fetchedAt: cycle2,
        windowId: 'gemini-5h',
        windowLabel: 'Gemini · 5h',
        durationSeconds: 18_000,
        usedPct: 0,
        remainingPct: 100,
        resetsAt: new Date(cycle2 + 5 * 3_600_000).toISOString(),
      },
    ],
    cycle2,
    makeId,
  );
  const committed = state.calibrationSamples['antigravity:acct::gemini-5h'] ?? [];
  assert.equal(committed.length, 1);
  assert.equal(committed[0]!.estimatedBudgetUsd, 350);
});

test('fair per-provider pruning prevents Codex steps from evicting Antigravity events and resists resetsAt drift', () => {
  const base = Date.UTC(2026, 11, 15, 0, 0, 0);
  const state = freshTelemetryState(base);

  // Add 10 Antigravity events on Day 1
  for (let i = 0; i < 10; i++) {
    appendUsageEvent(state, {
      id: `ag-${i}`,
      ts: base + i * 60_000,
      agentId: 'ag-1',
      provider: 'antigravity',
      model: 'gemini-4-neon',
      uncachedInputTokens: 10_000,
      cachedInputTokens: 100_000,
      outputTokens: 1_000,
      costUsd: 1,
      costSource: 'estimated',
      mode: 'delta',
    });
  }
  // Flood with 6500 Codex step events on Day 2
  const day2 = base + 86_400_000;
  for (let i = 0; i < 6500; i++) {
    appendUsageEvent(state, {
      id: `cx-${i}`,
      ts: day2 + i * 1000,
      agentId: 'cx-1',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      uncachedInputTokens: 1000,
      cachedInputTokens: 5000,
      outputTokens: 100,
      costUsd: 0.01,
      costSource: 'estimated',
      mode: 'step',
    });
  }

  pruneTelemetryState(state, day2 + 7_000_000);
  assert.equal(state.recentEvents.length, 6000);
  const keptAgy = state.recentEvents.filter((e) => e.provider === 'antigravity');
  assert.equal(keptAgy.length, 10);

  // Verify 5-minute resetsAt jitter mid-cycle never fabricates a fake cycle reset or 0% anchor
  let seq = 0;
  const makeId = () => `jr-${++seq}`;
  const resetA = new Date(day2 + 5 * 86_400_000).toISOString();
  const resetJitter = new Date(day2 + 5 * 86_400_000 + 5 * 60_000).toISOString();
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'codex:pro',
        sourceId: 'codex',
        sourceLabel: 'Codex',
        fetchedAt: day2,
        windowId: 'weekly',
        windowLabel: 'Weekly',
        durationSeconds: 604_800,
        usedPct: 90,
        remainingPct: 10,
        resetsAt: resetA,
      },
    ],
    day2,
    makeId,
  );
  recordQuotaSnapshots(
    state,
    [
      {
        reportId: 'codex:pro',
        sourceId: 'codex',
        sourceLabel: 'Codex',
        fetchedAt: day2 + 60_000,
        windowId: 'weekly',
        windowLabel: 'Weekly',
        durationSeconds: 604_800,
        usedPct: 90,
        remainingPct: 10,
        resetsAt: resetJitter,
      },
    ],
    day2 + 60_000,
    makeId,
  );
  assert.equal(state.calibrationSamples['codex:pro::weekly']?.length ?? 0, 0);
});

test('dynamic estimation adapts to moderate quota shifts (2x up / 0.5x down), time decay, and 45d retention', () => {
  const day0 = Date.UTC(2026, 10, 1, 0, 0, 0);
  const DAY = 86_400_000;
  const state = freshTelemetryState(day0);
  const winKey = 'antigravity:acct::gemini-weekly';

  const makeSample = (dayOffset: number, deltaPct: number, budget: number) => ({
    id: `dyn-${dayOffset}-${budget}`,
    ts: day0 + dayOffset * DAY,
    fromTs: day0 + dayOffset * DAY - 3_600_000,
    reportId: 'antigravity:acct',
    sourceId: 'antigravity',
    windowId: 'gemini-weekly',
    planLabel: null,
    resetsAt: new Date(day0 + (dayOffset + 5) * DAY).toISOString(),
    deltaPct,
    deltaCostUsd: (budget * deltaPct) / 100,
    estimatedBudgetUsd: budget,
    valid: true,
  });

  state.quotaSnapshots[winKey] = [
    {
      id: 'snap-latest',
      ts: day0 + 30 * DAY,
      fetchedAt: day0 + 30 * DAY,
      reportId: 'antigravity:acct',
      sourceId: 'antigravity',
      sourceLabel: 'Antigravity',
      accountLabel: null,
      planLabel: null,
      windowId: 'gemini-weekly',
      windowLabel: 'Gemini · Weekly',
      shortLabel: null,
      durationSeconds: 604_800,
      usedPct: 50,
      remainingPct: 50,
      resetsAt: new Date(day0 + 35 * DAY).toISOString(),
    },
  ];

  // 1) Time decay with sparse samples: a 28-day-old sample at $500 is heavily down-weighted
  //    compared to a fresh sample at $1000 even before regime-shift cutover triggers.
  state.calibrationSamples[winKey] = [makeSample(0, 10, 500), makeSample(28, 10, 1000)];
  const [decayedCard] = buildQuotaCards(state, day0 + 30 * DAY);
  assert.ok(decayedCard && decayedCard.estimatedBudgetUsd !== null);
  assert.ok(
    decayedCard.estimatedBudgetUsd > 950,
    `expected time-decayed budget > $950, got ${decayedCard.estimatedBudgetUsd}`,
  );

  // 2) Moderate upward regime shift (2.5x without planLabel change): 3 consistent recent samples supersede old tier.
  state.calibrationSamples[winKey] = [
    makeSample(10, 15, 500),
    makeSample(15, 15, 520),
    makeSample(20, 4, 1300),
    makeSample(22, 6, 1250),
    makeSample(24, 5, 1350),
  ];
  const [shiftedUpCard] = buildQuotaCards(state, day0 + 25 * DAY);
  assert.ok(shiftedUpCard && shiftedUpCard.estimatedBudgetUsd !== null);
  assert.equal(shiftedUpCard.sampleCount, 3);
  assert.ok(
    shiftedUpCard.estimatedBudgetUsd >= 1250 && shiftedUpCard.estimatedBudgetUsd <= 1350,
    `expected ~$1300 after upward regime shift, got ${shiftedUpCard.estimatedBudgetUsd}`,
  );

  // 3) Moderate downward regime shift (0.5x cut without planLabel change): adapts within 3 samples.
  state.calibrationSamples[winKey] = [
    makeSample(10, 15, 1400),
    makeSample(12, 15, 1350),
    makeSample(18, 5, 680),
    makeSample(20, 5, 700),
    makeSample(22, 5, 720),
  ];
  const [shiftedDownCard] = buildQuotaCards(state, day0 + 25 * DAY);
  assert.ok(shiftedDownCard && shiftedDownCard.estimatedBudgetUsd !== null);
  assert.equal(shiftedDownCard.sampleCount, 3);
  assert.ok(
    shiftedDownCard.estimatedBudgetUsd >= 680 && shiftedDownCard.estimatedBudgetUsd <= 720,
    `expected ~$700 after downward regime shift, got ${shiftedDownCard.estimatedBudgetUsd}`,
  );

  // 4) 45-day retention pruning drops stale samples while keeping at least the latest 3 if idle.
  state.calibrationSamples[winKey] = [
    makeSample(0, 10, 500),
    makeSample(5, 10, 500),
    makeSample(50, 10, 1000),
    makeSample(55, 10, 1000),
    makeSample(60, 10, 1000),
  ];
  pruneTelemetryState(state, day0 + 62 * DAY);
  assert.equal(state.calibrationSamples[winKey]!.length, 3);
  assert.equal(state.calibrationSamples[winKey]![0]!.estimatedBudgetUsd, 1000);
});
test('model filters scope local costs before ranking without recalibrating account windows', () => {
  const t = Date.UTC(2026, 11, 18, 6);
  const state = freshTelemetryState(t);
  const makeId = () => String(++i);
  let i = 0;
  const reports = (ts: number, usedPct: number) =>
    ['weekly', 'weekly_model_fable', 'weekly_model_opus'].map((windowId) => ({
      reportId: 'r',
      sourceId: 'claude',
      sourceLabel: 'Claude',
      windowId,
      windowLabel: windowId,
      durationSeconds: 604800,
      fetchedAt: ts,
      usedPct,
      remainingPct: 100 - usedPct,
      resetsAt: new Date(t + 604800000).toISOString(),
    }));
  recordQuotaSnapshots(state, reports(t, 0), t, makeId);
  const usage = {
    ts: t + 120000,
    agentId: 'a',
    provider: 'claude',
    uncachedInputTokens: 10,
    cachedInputTokens: 80,
    cacheWriteTokens: 10,
    outputTokens: 25,
    costSource: 'reported' as const,
    mode: 'delta' as const,
  };
  appendUsageEvent(state, { ...usage, id: makeId(), model: 'claude-opus-5-5', costUsd: 8 });
  appendUsageEvent(state, {
    ...usage,
    id: makeId(),
    model: 'anthropic/claude-fable-5.2',
    costUsd: 2,
  });
  const now = t + 600000;
  recordQuotaSnapshots(state, reports(now, 10), now, makeId);
  const dashboard = () =>
    buildUsageDashboard(state, { connected: true, period: 'day', model: 'claude-fable-5-2' }, now);
  const dash = dashboard();
  assert.equal(dash.summary.totalTokens, 125);
  assert.equal(dash.summary.cacheHitRate, 0.8);
  assert.equal(dash.quotas.length, 2);
  assert.equal(dash.quotas.find((x) => x.windowId === 'weekly')?.estimatedBudgetUsd, 100);
  assert.equal(
    dash.quotas.find((x) => x.windowId === 'weekly_model_fable')?.estimatedBudgetUsd,
    20,
  );
  for (const q of dash.quotas) {
    assert.equal(q.windowLocalCostUsd, 2);
    assert.equal(q.windowLocalTokens, 125);
    assert.deepEqual(
      q.modelShares.map((m) => m.model),
      ['claude-fable-5-2'],
    );
  }
  state.recentEvents = [];
  assert.deepEqual(
    dashboard().quotas.map((q) => q.modelShares.map((x) => x.model)),
    [['claude-fable-5-2'], ['claude-fable-5-2']],
  );
  assert.equal(
    matchesWindowScope('claude', 'weekly_model_future', 'claude', 'claude-fable-5-2'),
    false,
  );
  assert.equal(
    matchesWindowScope('claude', 'weekly_model_opus', 'claude', 'my-opus-wrapper'),
    false,
  );
  assert.equal(
    matchesWindowScope('claude', 'weekly_model_fable_5_1', 'claude', 'claude-fable-5-2'),
    false,
  );
  assert.equal(
    matchesWindowScope('claude', 'weekly_model_fable', 'anthropic', 'Claude Fable 5.2'),
    true,
  );
  assert.equal(
    matchesWindowScope('claude', 'weekly_model_opus', 'claude', 'claude-fable-5-2'),
    false,
  );
  assert.equal(
    normalizeUsageTokens('codex', { inputTokens: 10, cachedInputTokens: 50 }).totalTokens,
    50,
  );
});
test('Claude estimates missing writes never train quota budgets from an incomplete price', () => {
  const t = Date.UTC(2026, 11, 18, 6);
  const state = freshTelemetryState(t);
  let i = 0;
  const makeId = () => String(++i);
  const record = (ts: number, usedPct: number) =>
    recordQuotaSnapshots(
      state,
      [
        {
          reportId: 'r',
          sourceId: 'claude',
          sourceLabel: 'Claude',
          windowId: 'weekly_model_fable',
          windowLabel: 'Fable',
          durationSeconds: 604800,
          fetchedAt: ts,
          usedPct,
          remainingPct: 100 - usedPct,
          resetsAt: new Date(t + 604800000).toISOString(),
        },
      ],
      ts,
      makeId,
    );
  record(t, 0);
  appendUsageEvent(state, {
    id: 'u',
    ts: t + 120000,
    agentId: 'a',
    provider: 'claude',
    model: 'claude-fable-5-2',
    uncachedInputTokens: 10,
    cachedInputTokens: 80,
    outputTokens: 25,
    costSource: 'estimated',
    costUsd: 5,
    mode: 'delta',
  });
  record(t + 600000, 10);
  const [card] = buildQuotaCards(state, t + 600000);
  assert.equal(card?.estimatedBudgetUsd, null);
  assert.equal(card?.windowLocalCostUsd, 5);
  assert.equal(card?.windowPartialCost, true);
  assert.equal(card?.modelShares[0]?.estimatedQuotaPct, null);
  const data = buildUsageDashboard(state, { connected: true, period: 'day' }, t + 600000);
  assert.equal(data.summary.partialCost, true);
  assert.equal(data.summary.incompleteCache, true);
  assert.equal(data.byModel[0]?.partialCost, true);
  assert.equal(data.series.find((p) => p.totalTokens)?.partialCost, true);
});
