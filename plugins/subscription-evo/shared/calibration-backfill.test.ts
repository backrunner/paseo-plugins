import assert from 'node:assert/strict';
import test from 'node:test';
import { appendUsageEvent, buildQuotaCards, recordQuotaSnapshots } from './calibration';
import { freshTelemetryState, type UsageEventRecord } from './usage-model';

const start = Date.UTC(2026, 11, 17, 8);
const at = (minute: number) => start + minute * 60_000;

function fixture(provider = 'codex') {
  const state = freshTelemetryState(start);
  let seq = 0;
  const makeId = () => String(++seq);
  function poll(minute: number, pct: number, reportId = 'main') {
    recordQuotaSnapshots(
      state,
      [
        {
          reportId,
          sourceId: provider,
          sourceLabel: provider,
          windowId: 'five_hour',
          windowLabel: 'Session',
          durationSeconds: 18_000,
          resetsAt: new Date(at(300)).toISOString(),
          fetchedAt: at(minute),
          usedPct: pct,
          remainingPct: 100 - pct,
        },
      ],
      at(minute),
      makeId,
    );
  }
  function spend(minute: number, costUsd: number, overrides: Partial<UsageEventRecord> = {}) {
    appendUsageEvent(state, {
      id: makeId(),
      ts: at(minute),
      agentId: 'a',
      provider,
      model: provider === 'claude' ? 'claude-opus-5-5' : 'gpt-5.5',
      uncachedInputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 0,
      costUsd,
      costSource: 'reported',
      mode: 'delta',
      ...overrides,
    });
  }
  poll(0, 0);
  const card = (minute: number) => buildQuotaCards(state, at(minute))[0]!;
  return { state, poll, spend, card };
}

test('backfills a partially evicted first hour without an earlier hourly bucket', () => {
  const { state, spend, poll, card } = fixture();
  spend(10, 5);
  spend(25, 1);
  state.recentEvents.shift();
  poll(60, 6);
  const result = card(60);
  assert.equal(result.windowLocalCostUsd, 6);
  assert.equal(result.windowLocalTokens, 200);
  assert.equal(result.estimatedBudgetUsd, 100);
});

test('counts an exact event at the observation only once, excluding later same-hour spend', () => {
  const { state, spend, poll, card } = fixture();
  spend(10, 5);
  spend(90, 10);
  spend(95, 20);
  state.recentEvents.shift();
  poll(90, 15);
  assert.equal(card(90).windowLocalCostUsd, 15);
  assert.equal(card(90).estimatedBudgetUsd, 100);
  assert.equal(card(100).windowLocalCostUsd, 35);
});

test('prorates only missing spend up to the first retained event and keeps long turns exact', () => {
  const { state, spend, poll, card } = fixture();
  spend(10, 10);
  spend(30, 3);
  spend(50, 8, { startedAt: at(10) });
  state.recentEvents.shift();
  poll(15, 6);
  poll(30, 17);
  poll(50, 21);
  // $10 spread over the first 30 minutes, plus the $8 turn spread over minutes 10–50.
  assert.deepEqual(
    state.calibrationSamples['main::five_hour']!.map((s) => s.deltaCostUsd),
    [6, 11, 4],
  );
  assert.equal(card(50).estimatedBudgetUsd, 100);
});

test('preserves evicted unpriced or partial usage and excludes it from calibration', () => {
  for (const provider of ['codex', 'claude']) {
    const { state, spend, poll, card } = fixture(provider);
    const claude = provider === 'claude';
    spend(10, claude ? 1 : 0, { costSource: claude ? 'estimated' : 'unpriced' });
    spend(20, 5);
    state.recentEvents.shift();
    poll(60, 5);
    const result = card(60);
    assert.equal(result.windowUnpricedTokens, claude ? 0 : 100);
    assert.equal(result.windowPartialCost, claude);
    assert.equal(result.estimatedBudgetUsd, null);
  }
});

test('never backfills account-ambiguous buckets when the provider has multiple reports', () => {
  const { state, spend, poll } = fixture();
  poll(0, 0, 'second');
  spend(10, 5, { reportId: 'second' });
  spend(25, 1, { reportId: 'main' });
  state.recentEvents.shift();
  const cards = buildQuotaCards(state, at(60));
  assert.equal(cards.find((c) => c.reportId === 'main')?.windowLocalCostUsd, 1);
  assert.equal(cards.find((c) => c.reportId === 'second')?.windowLocalCostUsd, 0);
});
