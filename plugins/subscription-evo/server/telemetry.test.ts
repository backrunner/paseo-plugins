import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UsageReportEntry } from '@getpaseo/protocol/messages';
import type { Agent, AgentObservationHandlers, Bridge } from './bridge';
import { TelemetryStore } from './telemetry-store';
import { TelemetryCollector } from './telemetry';

function fakeAgent(overrides: Partial<Agent> & { id: string; provider: string }): Agent {
  return {
    model: null,
    cwd: '/tmp/project',
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    lastUserMessageAt: null,
    status: 'running',
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
    ...overrides,
  } as Agent;
}

test('TelemetryCollector seeds existing agents without spikes, accumulates Codex steps, and deduplicates turn_after', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-telemetry-'));
  try {
    let clock = Date.UTC(2026, 11, 15, 8, 0, 0);
    let observerHandlers: AgentObservationHandlers | null = null;
    let cachedUsageCalls = 0;
    let latestSnap: Agent | null = null;

    const bridge: Pick<Bridge, 'snapshot' | 'cachedUsageList' | 'observeAgents'> = {
      snapshot: async () => {
        if (!latestSnap) throw new Error('missing');
        return latestSnap;
      },
      cachedUsageList: async () => {
        cachedUsageCalls++;
        return [] as UsageReportEntry[];
      },
      observeAgents: (handlers) => {
        observerHandlers = handlers;
        return () => {
          observerHandlers = null;
        };
      },
    };

    const store = new TelemetryStore(dir, () => clock);
    await store.open();
    const collector = new TelemetryCollector(store, bridge, () => clock);
    collector.start();

    const getHandlers = (): AgentObservationHandlers => {
      assert.ok(observerHandlers);
      return observerHandlers;
    };

    // 1) Initial snapshot of an already-running Codex agent -> seed only (0 recorded)
    const initialCodex = fakeAgent({
      id: 'codex-1',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      activeTurn: { turnId: 't1', startedAt: null },
      lastUsage: {
        inputTokens: 50_000,
        cachedInputTokens: 40_000,
        outputTokens: 200,
        contextWindowUsedTokens: 50_200,
      },
    });
    getHandlers().onSnapshot([initialCodex]);
    assert.equal(collector.dashboard(true, { period: 'day' }).summary.totalTokens, 0);

    // 2) Step 1 during turn t2
    clock += 5000;
    const step1 = fakeAgent({
      id: 'codex-1',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      activeTurn: { turnId: 't2', startedAt: null },
      lastUsage: {
        inputTokens: 80_000,
        cachedInputTokens: 70_000,
        outputTokens: 300,
        contextWindowUsedTokens: 80_300,
      },
    });
    getHandlers().onUpsert(step1);

    // 3) Step 2 during same turn t2
    clock += 5000;
    const step2 = fakeAgent({
      id: 'codex-1',
      provider: 'codex',
      model: 'gpt-6.3-astra',
      activeTurn: { turnId: 't2', startedAt: null },
      lastUsage: {
        inputTokens: 83_254,
        cachedInputTokens: 83_046,
        outputTokens: 187,
        contextWindowUsedTokens: 83_441,
      },
    });
    getHandlers().onUpsert(step2);

    // 4) turn.after re-fetches exact same step2 snapshot -> MUST NOT double count!
    latestSnap = step2;
    await collector.onTurnAfter('codex-1', 't2');

    const dash = collector.dashboard(true, { period: 'day' });
    // Step1 total = 80,300 (10,000 uncached + 70,000 cached + 300 output)
    // Step2 total = 83,441 (208 uncached + 83,046 cached + 187 output)
    assert.equal(dash.summary.uncachedInputTokens, 10_208);
    assert.equal(dash.summary.cachedInputTokens, 153_046);
    assert.equal(dash.summary.outputTokens, 487);
    assert.equal(dash.summary.totalTokens, 163_741);
    assert.equal(dash.summary.turns, 1);

    // 5) Claude per-turn token usage + session-cumulative SDK reported totalCostUsd
    clock += 10_000;
    const claude1 = fakeAgent({
      id: 'claude-1',
      provider: 'claude',
      model: 'claude-opus-5-5',
      activeTurn: { turnId: 'ct1', startedAt: null },
      lastUsage: {
        inputTokens: 50,
        cachedInputTokens: 100_000,
        outputTokens: 1_000,
        totalCostUsd: 0.45,
      },
    });
    getHandlers().onUpsert(claude1);

    clock += 10_000;
    const claude2 = fakeAgent({
      id: 'claude-1',
      provider: 'claude',
      model: 'claude-opus-5-5',
      activeTurn: { turnId: 'ct2', startedAt: null },
      lastUsage: {
        inputTokens: 120,
        cachedInputTokens: 250_000,
        outputTokens: 3_500,
        totalCostUsd: 1.25,
      },
    });
    getHandlers().onUpsert(claude2);

    const claudeDash = collector.dashboard(true, { period: 'day', provider: 'claude' });
    assert.equal(claudeDash.summary.uncachedInputTokens, 170);
    assert.equal(claudeDash.summary.cachedInputTokens, 350_000);
    assert.equal(claudeDash.summary.outputTokens, 4_500);
    assert.equal(claudeDash.summary.costUsd, 1.25);
    assert.equal(claudeDash.summary.reportedCostUsd, 1.25);
    assert.equal(claudeDash.summary.turns, 2);

    // Verify persistence across reopen
    await collector.stop();
    const reopened = new TelemetryStore(dir, () => clock);
    await reopened.open();
    const reloaded = new TelemetryCollector(reopened, bridge, () => clock);
    const reloadedDash = reloaded.dashboard(true, { period: 'day' });
    assert.equal(reloadedDash.summary.totalTokens, 163_741 + 354_670);
    assert.ok(cachedUsageCalls >= 1);

    // Test export, reset-calibration, clear-history
    const exp = await reloaded.manage('export');
    assert.equal(exp.ok, true);
    assert.ok(exp.exportedJson && exp.exportedJson.includes('claude-opus-5-5'));
    await reloaded.manage('clear-history');
    assert.equal(reloaded.dashboard(true, { period: 'day' }).summary.totalTokens, 0);
    await reloaded.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stale turn snapshots and context-only updates never duplicate a billed model step', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-telemetry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const step = (n: number, used = n) =>
    fakeAgent({
      id: 'codex-1',
      provider: 'codex',
      model: 'test',
      activeTurn: { turnId: '1', startedAt: null },
      lastUsage: { inputTokens: n, outputTokens: 1, contextWindowUsedTokens: used },
    });
  const collector = new TelemetryCollector(store, { snapshot: async () => step(100) });
  const pending = collector.onTurnBefore('codex-1');
  collector.observeAgent(step(200));
  await pending;
  collector.observeAgent(step(200));
  collector.observeAgent(step(200, 210));
  const after = collector.onTurnAfter('codex-1', '1');
  collector.observeAgent(step(300));
  await after;
  assert.deepEqual(
    store.state.recentEvents.map((e) => e.uncachedInputTokens),
    [200, 300],
  );
  await collector.stop();
});

test('inconsistent quota values cannot poison persisted usage history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-telemetry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const collector = new TelemetryCollector(store, {
    snapshot: async () => {
      throw new Error('unused');
    },
  });
  collector.observeAgent(
    fakeAgent({ id: 'id', provider: 'claude', lastUsage: { inputTokens: 15, outputTokens: 5 } }),
  );
  const entry = {
    id: 'report',
    sourceId: 'claude',
    sourceLabel: 'Claude',
    fetchedAt: new Date().toISOString(),
    report: {
      status: 'available',
      windows: [{ id: 'weekly', label: 'Weekly', usedPct: 10, remainingPct: 101 }],
    },
  };
  collector.ingestUsageReports([entry as UsageReportEntry]);
  await collector.stop();
  const next = new TelemetryStore(dir);
  await next.open();
  assert.equal(next.state.recentEvents.length, 1);
  assert.deepEqual(next.state.quotaSnapshots, {});
  await next.close();
});

test('a failed explicit history clear cannot claim success or discard the previous counters', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-telemetry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const collector = new TelemetryCollector(store, {
    snapshot: async () => {
      throw new Error('unused');
    },
  });
  collector.observeAgent(
    fakeAgent({ id: 'id', provider: 'claude', lastUsage: { inputTokens: 15, outputTokens: 5 } }),
  );
  await store.flush();
  await rename(dir, dir + '-moved');
  try {
    const clear = collector.manage('clear-history');
    await Promise.resolve();
    collector.observeAgent(
      fakeAgent({ id: 'id', provider: 'claude', lastUsage: { inputTokens: 45, outputTokens: 10 } }),
    );
    await assert.rejects(clear);
    assert.equal(store.state.recentEvents.length, 2);
    assert.equal(collector.dashboard(true, { period: 'day' }).summary.totalTokens, 75);
  } finally {
    await rename(dir + '-moved', dir);
    await collector.stop();
  }
});

test('Claude cumulative totalCostUsd never re-bills session total when per-turn tokens drop or session reloads closed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-telemetry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 16, 1, 0, 0);
  const store = new TelemetryStore(dir, () => clock);
  await store.open();
  const collector = new TelemetryCollector(
    store,
    {
      snapshot: async () => {
        throw new Error('unused');
      },
    },
    () => clock,
  );

  // Turn 1: 6M cached + 58.8k output, cumulative cost $18.79
  collector.observeAgent(
    fakeAgent({
      id: 'claude-fable',
      provider: 'claude',
      model: null,
      runtimeInfo: { provider: 'claude', sessionId: 'sess-1', model: 'claude-fable-5-2' },
      persistence: { provider: 'claude', sessionId: 'sess-1' },
      status: 'idle',
      lastUsage: {
        inputTokens: 94,
        cachedInputTokens: 6_038_911,
        outputTokens: 58_888,
        totalCostUsd: 18.788778,
      },
    }),
  );

  // Turn 2: smaller per-turn tokens (26 < 94, 1.64M < 6.03M), cumulative cost rises $18.788778 -> $20.330001 (+$1.541223)
  clock += 9 * 60_000;
  collector.observeAgent(
    fakeAgent({
      id: 'claude-fable',
      provider: 'claude',
      model: null,
      runtimeInfo: { provider: 'claude', sessionId: 'sess-1', model: 'claude-fable-5-2' },
      persistence: { provider: 'claude', sessionId: 'sess-1' },
      status: 'idle',
      lastUsage: {
        inputTokens: 26,
        cachedInputTokens: 1_646_733,
        outputTokens: 5_213,
        totalCostUsd: 20.330001,
      },
    }),
  );

  let dash = collector.dashboard(true, { period: 'day', provider: 'claude' });
  assert.equal(dash.byModel[0]?.model, 'claude-fable-5-2');
  assert.equal(dash.summary.uncachedInputTokens, 120);
  assert.equal(dash.summary.cachedInputTokens, 7_685_644);
  assert.equal(dash.summary.outputTokens, 64_101);
  assert.equal(dash.summary.costUsd, 20.330001);

  // Plugin reload while session was unloaded (`status: 'closed'`, `lastUsage: undefined`)
  await collector.stop();
  clock += 60 * 60_000;
  const reopened = new TelemetryStore(dir, () => clock);
  await reopened.open();
  let observerHandlers: AgentObservationHandlers | null = null;
  const reloaded = new TelemetryCollector(
    reopened,
    {
      snapshot: async () => {
        throw new Error('unused');
      },
      observeAgents: (h) => {
        observerHandlers = h;
        return () => {};
      },
    },
    () => clock,
  );
  reloaded.start();
  observerHandlers!.onSnapshot([
    fakeAgent({
      id: 'claude-fable',
      provider: 'claude',
      model: 'claude-fable-5-2',
      persistence: { provider: 'claude', sessionId: 'sess-1' },
      status: 'closed',
      lastUsage: undefined,
    }),
  ]);

  // Turn 3 after `--resume sess-1`: cumulative cost rises $20.330001 -> $22.830001 (+$2.50)
  clock += 5 * 60_000;
  observerHandlers!.onUpsert(
    fakeAgent({
      id: 'claude-fable',
      provider: 'claude',
      model: 'claude-fable-5-2',
      persistence: { provider: 'claude', sessionId: 'sess-1' },
      status: 'idle',
      lastUsage: {
        inputTokens: 100,
        cachedInputTokens: 2_000_000,
        outputTokens: 8_000,
        totalCostUsd: 22.830001,
      },
    }),
  );

  dash = reloaded.dashboard(true, { period: 'day', provider: 'claude' });
  assert.equal(dash.summary.costUsd, 22.830001);

  // Even after `clear-history`, an active session's baseline prevents dumping $22.83 on Turn 4
  await reloaded.manage('clear-history');
  clock += 60_000;
  observerHandlers!.onUpsert(
    fakeAgent({
      id: 'claude-fable',
      provider: 'claude',
      model: 'claude-fable-5-2',
      persistence: { provider: 'claude', sessionId: 'sess-1' },
      status: 'idle',
      lastUsage: {
        inputTokens: 50,
        cachedInputTokens: 500_000,
        outputTokens: 2_000,
        totalCostUsd: 23.330001,
      },
    }),
  );
  dash = reloaded.dashboard(true, { period: 'day', provider: 'claude' });
  assert.equal(dash.summary.costUsd, 0.5);
  await reloaded.stop();
});

test('ACP / Antigravity per-turn tokens are never subtracted across distinct turns and ACP cost updates do not double-bill', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-telemetry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 16, 2, 0, 0);
  const store = new TelemetryStore(dir, () => clock);
  await store.open();
  const collector = new TelemetryCollector(
    store,
    {
      snapshot: async () => {
        throw new Error('unused');
      },
    },
    () => clock,
  );

  // Turn 1
  collector.observeAgent(
    fakeAgent({
      id: 'ag-1',
      provider: 'antigravity',
      model: 'gemini-4-carbon',
      activeTurn: { turnId: 'acp:t1', startedAt: null },
      lastUsage: {
        inputTokens: 100_000,
        cachedInputTokens: 1_000_000,
        outputTokens: 10_000,
      },
    }),
  );

  // Turn 2 has strictly LARGER per-turn tokens in all 3 fields -> must NOT subtract Turn 1!
  clock += 60_000;
  collector.observeAgent(
    fakeAgent({
      id: 'ag-1',
      provider: 'antigravity',
      model: 'gemini-4-carbon',
      activeTurn: { turnId: 'acp:t2', startedAt: null },
      lastUsage: {
        inputTokens: 250_000,
        cachedInputTokens: 3_000_000,
        outputTokens: 25_000,
      },
    }),
  );

  const agDash = collector.dashboard(true, { period: 'day', provider: 'antigravity' });
  assert.equal(agDash.summary.uncachedInputTokens, 350_000);
  assert.equal(agDash.summary.cachedInputTokens, 4_000_000);
  assert.equal(agDash.summary.outputTokens, 35_000);

  // ACP agent emitting `usage_update` (totalCostUsd) before `recordTurnUsage` (tokens)
  clock += 10_000;
  collector.observeAgent(
    fakeAgent({
      id: 'acp-cost',
      provider: 'opencode',
      model: 'openai/gpt-5.4',
      activeTurn: { turnId: 'acp:c1', startedAt: null },
      lastUsage: {
        contextWindowUsedTokens: 50_000,
        totalCostUsd: 0.4,
      },
    }),
  );
  clock += 1_000;
  collector.observeAgent(
    fakeAgent({
      id: 'acp-cost',
      provider: 'opencode',
      model: 'openai/gpt-5.4',
      activeTurn: { turnId: 'acp:c1', startedAt: null },
      lastUsage: {
        contextWindowUsedTokens: 50_000,
        inputTokens: 10_000,
        cachedInputTokens: 40_000,
        outputTokens: 1_000,
        totalCostUsd: 0.4,
      },
    }),
  );

  const ocDash = collector.dashboard(true, { period: 'day', provider: 'opencode' });
  assert.equal(ocDash.summary.totalTokens, 51_000);
  assert.equal(ocDash.summary.costUsd, 0.4);
  assert.equal(ocDash.summary.reportedCostUsd, 0.4);
  await collector.stop();
});

test('an ACP bill arriving after a token estimate only seeds the next cumulative delta', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-acp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const first = fakeAgent({
    id: 'acp',
    provider: 'opencode',
    model: 'openai/gpt-5.4',
    activeTurn: { turnId: 'acp:one', startedAt: null },
    lastUsage: { inputTokens: 50000, outputTokens: 2000 },
  });
  const collector = new TelemetryCollector(store, { snapshot: async () => first });
  collector.observeAgent(first);
  const estimate = store.state.recentEvents[0]!;
  assert.equal(estimate.costSource, 'estimated');
  assert.ok(estimate.costUsd > 0);
  await collector.stop();

  // Reloading with the same token counts must preserve the gap in the bill.
  const reopened = new TelemetryStore(dir);
  await reopened.open();
  const next = new TelemetryCollector(reopened, { snapshot: async () => first });
  next.observeAgent(first, { seedOnly: true });
  const billed = { ...first, lastUsage: { ...first.lastUsage, totalCostUsd: 0.4 } };
  assert.equal(next.observeAgent(billed), false);
  assert.equal(reopened.state.recentEvents.length, 1);
  next.observeAgent({
    ...first,
    activeTurn: { turnId: 'acp:two', startedAt: null },
    lastUsage: { inputTokens: 40000, outputTokens: 1000, totalCostUsd: 0.65 },
  });
  assert.equal(reopened.state.recentEvents.at(-1)?.costUsd, 0.25);
  const third = {
    ...first,
    activeTurn: { turnId: 'acp:three', startedAt: null },
    lastUsage: { inputTokens: 45000, outputTokens: 1500 },
  };
  next.observeAgent(third);
  assert.equal(
    next.observeAgent({ ...third, lastUsage: { ...third.lastUsage, totalCostUsd: 1 } }),
    false,
  );
  assert.equal(reopened.state.recentEvents.length, 3);

  // If no local price was available, retain the first real bill.
  const unknown = { ...first, id: 'unknown', model: 'unknown' };
  next.observeAgent(unknown);
  next.observeAgent({ ...unknown, lastUsage: billed.lastUsage });
  assert.equal(reopened.state.recentEvents.at(-1)?.costUsd, 0.4);
  // A missing bill in one session cannot suppress the next session's bill.
  const switched = { ...first, id: 'switched' };
  next.observeAgent({ ...switched, persistence: { provider: 'opencode', sessionId: 'old' } });
  next.observeAgent({
    ...switched,
    persistence: { provider: 'opencode', sessionId: 'new' },
    activeTurn: { turnId: 'acp:new', startedAt: null },
    lastUsage: { inputTokens: 10, outputTokens: 25, totalCostUsd: 0.02 },
  });
  assert.equal(reopened.state.recentEvents.at(-1)?.costUsd, 0.02);
  await next.stop();
});

test('repeated activeTurn timestamps cannot extend a later delta into an earlier quota interval', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-progress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = Date.UTC(2026, 11, 16, 10);
  let now = start;
  const step = 5 * 60_000;
  const store = new TelemetryStore(dir, () => now);
  await store.open();
  const agent = fakeAgent({
    id: 'progress',
    provider: 'claude',
    model: 'claude-opus-5-5',
    activeTurn: { turnId: 'one', startedAt: new Date(start).toISOString() },
  });
  const collector = new TelemetryCollector(store, { snapshot: async () => agent }, () => now);
  const observed = (n: number) => ({
    ...agent,
    lastUsage: { inputTokens: n * 100, outputTokens: n * 200, totalCostUsd: n },
  });
  const report = (usedPct: number) =>
    ({
      id: 'claude:acct',
      sourceId: 'claude',
      sourceLabel: 'Claude',
      fetchedAt: new Date(now).toISOString(),
      report: {
        status: 'available',
        windows: [{ id: 'five_hour', label: 'Session', usedPct, remainingPct: 100 - usedPct }],
      },
    }) as UsageReportEntry;
  collector.ingestUsageReports([report(0)]);
  collector.observeAgent(agent);
  now += step;
  collector.observeAgent(observed(1));
  collector.ingestUsageReports([report(10)]);
  now += 1000;
  assert.equal(collector.observeAgent(observed(1)), false);
  now = start + step * 2;
  collector.observeAgent(observed(2));
  now += step;
  collector.observeAgent({ ...observed(3), status: 'idle', activeTurn: null });
  assert.deepEqual(
    store.state.recentEvents.map((e) => [e.startedAt, e.ts, e.costUsd]),
    [
      [start, start + step, 1],
      [start + step, start + 2 * step, 1],
      [start + 2 * step, start + 3 * step, 1],
    ],
  );
  assert.equal(store.state.calibrationSamples['claude:acct::five_hour']?.[0]?.deltaCostUsd, 1);
  await collector.stop();
});

test('in-flight long turns defer mid-turn quota ticks and settle accurately upon turn completion', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-telemetry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 16, 10, 0, 0);
  const resetsAt = new Date(clock + 5 * 3_600_000).toISOString();
  let currentAgent = fakeAgent({
    id: 'claude-long',
    provider: 'claude',
    model: 'claude-fable-5-2',
    status: 'idle',
    activeTurn: null,
  });

  const store = new TelemetryStore(dir, () => clock);
  await store.open();
  const collector = new TelemetryCollector(
    store,
    { snapshot: async () => currentAgent },
    () => clock,
  );

  const reportAt = (ts: number, usedPct: number, resetIso = resetsAt): UsageReportEntry =>
    ({
      id: 'claude:acct',
      sourceId: 'claude',
      sourceLabel: 'Claude',
      account: { label: 'acct' },
      fetchedAt: new Date(ts).toISOString(),
      report: {
        status: 'available',
        planLabel: 'Max 5x',
        windows: [
          {
            id: 'five_hour',
            label: 'Session',
            durationSeconds: 18_000,
            usedPct,
            remainingPct: 100 - usedPct,
            resetsAt: resetIso,
          },
        ],
      },
    }) as UsageReportEntry;

  // Baseline 0% before turn starts
  collector.ingestUsageReports([reportAt(clock, 0)]);

  // Long turn starts at t = +1m
  clock += 60_000;
  currentAgent = fakeAgent({
    id: 'claude-long',
    provider: 'claude',
    model: 'claude-fable-5-2',
    status: 'running',
    activeTurn: { turnId: 'long-1', startedAt: new Date(clock).toISOString() },
  });
  await collector.onTurnBefore('claude-long');

  // Mid-turn 5-min quota polls observe +57%, +87%, +98%, and even 100% 1s before turn.after!
  for (const [mins, pct, jitterMs] of [
    [5, 57, 120],
    [10, 87, -340],
    [15, 98, 510],
    [20, 100, 890],
  ] as const) {
    clock += 5 * 60_000;
    const jitteredReset = new Date(Date.parse(resetsAt) + jitterMs).toISOString();
    collector.ingestUsageReports([reportAt(clock, pct, jitteredReset)]);
  }

  // No premature $0 external_usage samples were cut while the turn was running
  assert.equal(store.state.calibrationSamples['claude:acct::five_hour']?.length ?? 0, 0);

  // 1 second later, turn finishes and emits $40.00 total turn cost
  clock += 1_000;
  currentAgent = fakeAgent({
    id: 'claude-long',
    provider: 'claude',
    model: 'claude-fable-5-2',
    status: 'idle',
    activeTurn: null,
    lastUsage: {
      inputTokens: 200,
      cachedInputTokens: 5_000_000,
      outputTokens: 50_000,
      totalCostUsd: 40,
    },
  });
  await collector.onTurnAfter('claude-long', 'long-1');

  const cards = collector.dashboard(true, { period: 'day' }).quotas;
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.usedPct, 100);
  assert.equal(cards[0]!.rejectedExternalCount, 0);
  assert.equal(cards[0]!.sampleCount, 1);
  assert.equal(cards[0]!.estimatedBudgetUsd, 40);
  await collector.stop();
});

test('TelemetryCollector settles long-deferred manual refreshes across overlapping turns, syncCachedQuota, and agent close', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-telemetry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 19, 18, 0, 0);
  const resetsAt = new Date(clock + 5 * 3_600_000).toISOString();
  let cachedReports: UsageReportEntry[] = [];
  let cachedCalls = 0;

  const ag1 = fakeAgent({
    id: 'ag-1',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    status: 'running',
    activeTurn: { turnId: 'acp:t1', startedAt: new Date(clock + 60_000).toISOString() },
  });
  const ag2 = fakeAgent({
    id: 'ag-2',
    provider: 'antigravity',
    model: 'gemini-4-neon',
    status: 'running',
    activeTurn: { turnId: 'acp:t2', startedAt: new Date(clock + 35 * 60_000).toISOString() },
  });

  const store = new TelemetryStore(dir, () => clock);
  await store.open();
  const collector = new TelemetryCollector(
    store,
    {
      snapshot: async (id) => (id === 'ag-1' ? ag1 : ag2),
      cachedUsageList: async () => {
        cachedCalls++;
        return cachedReports;
      },
    },
    () => clock,
  );

  const reportAt = (ts: number, usedPct: number): UsageReportEntry =>
    ({
      id: 'antigravity:acct',
      sourceId: 'antigravity',
      sourceLabel: 'Antigravity',
      refresh: 'manual',
      fetchedAt: new Date(ts).toISOString(),
      report: {
        status: 'available',
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini · 5h',
            durationSeconds: 18_000,
            usedPct,
            remainingPct: 100 - usedPct,
            resetsAt,
          },
        ],
      },
    }) as UsageReportEntry;

  // Baseline at 0%
  cachedReports = [reportAt(clock, 0)];
  await collector.syncCachedQuota(0);
  assert.equal(cachedCalls, 1);

  // Turn 1 starts at +1m on ag-1
  clock += 60_000;
  await collector.onTurnBefore('ag-1');

  // User manually refreshes at +30m while ag-1 is running -> deferred
  clock += 29 * 60_000;
  cachedReports = [reportAt(clock, 5.0)];
  await collector.syncCachedQuota(0);
  assert.equal(store.state.calibrationSamples['antigravity:acct::gemini-5h']?.length ?? 0, 0);

  // Turn 2 starts on ag-2 at +35m (AFTER the +30m refresh!)
  clock += 5 * 60_000;
  await collector.onTurnBefore('ag-2');

  // Turn 1 finishes at +45m (15 min > 5 min after the +30m refresh!) while ag-2 is STILL running!
  clock += 10 * 60_000;
  ag1.status = 'idle';
  ag1.activeTurn = null;
  ag1.lastUsage = {
    inputTokens: 1_000_000,
    cachedInputTokens: 10_000_000,
    outputTokens: 1_400_000, // gemini-4-neon: $3 + $1.5 + $21 = $25.50 across 44m -> ~29/44 = $16.81 before +30m
  };
  await collector.onTurnAfter('ag-1', 'acp:t1');

  // +30m refresh settled immediately even though ag-2 started at +35m and >5m elapsed!
  const cards = collector.dashboard(true, { period: 'day' }).quotas;
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.sampleCount, 1);
  assert.ok(cards[0]!.estimatedBudgetUsd !== null && cards[0]!.estimatedBudgetUsd > 300);

  // Now simulate another manual refresh at +50m while ag-2 is running, then ag-2 closes without turn.after
  clock += 5 * 60_000;
  cachedReports = [reportAt(clock, 7.0)];
  await collector.syncCachedQuota(0);
  assert.equal(store.state.calibrationSamples['antigravity:acct::gemini-5h']!.length, 1);

  clock += 10 * 60_000;
  collector.onAgentInactive('ag-2');
  // Unblocked once ag-2 closed!
  assert.equal(store.state.calibrationSamples['antigravity:acct::gemini-5h']!.length, 2);
  await collector.stop();
});
test('picker changes do not rebill the previous model, even across an idle final snapshot and reload', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-switch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const opus = 'claude-opus-5-5',
    fable = 'claude-fable-5-2';
  const initial = fakeAgent({
    id: 'a',
    provider: 'claude',
    model: opus,
    status: 'idle',
    runtimeInfo: { provider: 'claude', sessionId: 's', model: opus },
    lastUsage: { inputTokens: 11, cachedInputTokens: 100, outputTokens: 5, totalCostUsd: 2 },
  });
  const collector = new TelemetryCollector(store, { snapshot: async () => initial });
  collector.observeAgent(initial);
  const switched = { ...initial, model: 'anthropic/claude-fable-5.2[1m]' };
  assert.equal(collector.observeAgent(switched), false);
  const turn = {
    ...switched,
    activeTurn: { turnId: 'f1', startedAt: null },
    status: 'running' as const,
  };
  collector.observeAgent(turn);
  collector.observeAgent({ ...turn, lastUsage: { contextWindowUsedTokens: 100000 } });
  const pending = collector.dashboard(true, { period: 'day' });
  assert.deepEqual(pending.pendingModels, [fable]);
  assert.equal(pending.summary.totalTokens, 116);
  assert.deepEqual(
    pending.byModel.map((x) => x.model),
    [opus],
  );
  // The composer already points at the next model when the bill arrives.
  const final = {
    ...initial,
    lastUsage: { inputTokens: 18, cachedInputTokens: 200, outputTokens: 10, totalCostUsd: 2.75 },
  };
  collector.observeAgent(final);
  const dashboard = collector.dashboard(true, { period: 'day', model: fable });
  assert.deepEqual(dashboard.pendingModels, []);
  assert.equal(dashboard.summary.totalTokens, 228);
  assert.equal(dashboard.summary.costUsd, 0.75);
  assert.equal(dashboard.summary.cacheHitRate, null);
  assert.equal(store.state.recentEvents.at(-1)?.turnId, 'f1');
  assert.equal(collector.observeAgent({ ...final, model: fable }), false);
  assert.equal(collector.observeAgent(final), false);
  await collector.stop();
  const reopened = new TelemetryStore(dir);
  await reopened.open();
  const after = new TelemetryCollector(reopened, { snapshot: async () => final });
  assert.equal(after.observeAgent({ ...final, model: fable }), false);
  after.observeAgent({
    ...final,
    activeTurn: { turnId: 't3', startedAt: null },
    lastUsage: { ...final.lastUsage, totalCostUsd: 3 },
  });
  const total = after.dashboard(true, { period: 'day' }).summary;
  assert.equal(total.costUsd, 3);
  assert.equal(total.totalTokens, 116 + 228 * 2);
  assert.equal(total.turns, 3);
  await after.stop();
});

test('Claude verification is opt-in, precedes settlement, and never replaces reported cost or duplicates a result', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  let observer!: AgentObservationHandlers;
  let reads = 0;
  const agent = fakeAgent({
    id: 'a',
    provider: 'claude',
    model: 'claude-opus-5-5',
    status: 'idle',
    lastUsage: { inputTokens: 10, cachedInputTokens: 80, outputTokens: 25, totalCostUsd: 1 },
  });
  const collector = new TelemetryCollector(
    store,
    {
      snapshot: async () => agent,
      observeAgents(h) {
        observer = h;
        return () => {};
      },
    },
    Date.now,
    undefined,
    async () => {
      reads++;
      return { model: 'claude-fable-5-2', cacheWriteTokens: 10, oneHourTokens: 5 };
    },
  );
  collector.start();
  observer.onUpsert({ ...agent, id: 'default' });
  assert.equal(reads, 0);
  store.state.verifyClaudeUsage = true;
  observer.onSnapshot([{ ...agent, id: 'seed' }]);
  observer.onUpsert({
    ...agent,
    status: 'running',
    activeTurn: { turnId: 't', startedAt: null },
    lastUsage: undefined,
  });
  observer.onUpsert(agent);
  observer.onUpsert(agent);
  await collector.onTurnAfter('a', 't');
  assert.equal(reads, 1);
  const dash = collector.dashboard(true, { period: 'day', model: 'claude-fable-5-2' });
  assert.equal(dash.summary.cacheWriteTokens, 10);
  assert.equal(dash.summary.cacheHitRate, 0.8);
  assert.equal(dash.summary.totalTokens, 125);
  assert.equal(dash.summary.reportedCostUsd, 1);
  assert.equal(dash.byModel[0]?.totalTokens, 125);
  assert.equal(dash.byProvider[0]?.cacheHitRate, 0.8);
  assert.equal(
    dash.series.reduce((n, p) => n + p.totalTokens, 0),
    125,
  );
  assert.equal(collector.dashboard(true, { period: 'day' }).summary.cacheHitRate, null);
  await collector.stop();
  const reopened = new TelemetryStore(dir);
  await reopened.open();
  assert.equal(reopened.state.recentEvents.at(-1)?.cacheWriteTokens, 10);
  assert.equal(reopened.state.verifyClaudeUsage, true);
  await reopened.close();
});

test('unknown resumed session totals are never assigned to a single model turn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-baseline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const agent = fakeAgent({
    id: 'a',
    provider: 'claude',
    model: 'claude-fable-5-2',
    status: 'closed',
    persistence: { provider: 'claude', sessionId: 'a' },
  });
  const collector = new TelemetryCollector(store, { snapshot: async () => agent });
  collector.observeAgent(agent, { seedOnly: true });
  collector.observeAgent({
    ...agent,
    status: 'idle',
    lastUsage: { inputTokens: 10, cachedInputTokens: 1000000, totalCostUsd: 3 },
  });
  assert.equal(store.state.recentEvents[0]?.costSource, 'estimated');
  assert.equal(store.state.recentEvents[0]?.costUsd, 0.20008);
  collector.observeAgent({
    ...agent,
    status: 'idle',
    lastUsage: { inputTokens: 12, cachedInputTokens: 1200000, totalCostUsd: 3.5 },
  });
  assert.equal(store.state.recentEvents[1]?.costUsd, 0.5);
  await collector.stop();
});
test('detached conflicting model evidence stays unattributed and a missing bill cannot be charged twice', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-ambiguous-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const snap = fakeAgent({
    id: 'a',
    status: 'idle',
    provider: 'claude',
    model: 'claude-opus-5-5',
    runtimeInfo: { provider: 'claude', model: 'claude-fable-5-2', sessionId: 'one' },
    lastUsage: { inputTokens: 1, outputTokens: 20, cachedInputTokens: 120, totalCostUsd: 1 },
  });
  const collector = new TelemetryCollector(store, { snapshot: async () => snap });
  collector.observeAgent(snap);
  assert.equal(store.state.recentEvents[0]?.model, 'unknown');
  collector.observeAgent({
    ...snap,
    model: null,
    lastUsage: { inputTokens: 5, cachedInputTokens: 1000000, outputTokens: 25 },
  });
  collector.observeAgent({
    ...snap,
    model: null,
    lastUsage: { inputTokens: 10, cachedInputTokens: 1000000, outputTokens: 40, totalCostUsd: 4 },
  });
  assert.deepEqual(
    store.state.recentEvents.map((x) => x.costSource),
    ['reported', 'estimated', 'estimated'],
  );
  assert.equal(store.state.recentEvents.at(-1)?.model, 'claude-fable-5-2');
  collector.observeAgent({
    ...snap,
    model: null,
    lastUsage: { inputTokens: 10, cachedInputTokens: 1000000, outputTokens: 45, totalCostUsd: 4.5 },
  });
  assert.equal(store.state.recentEvents.at(-1)?.costUsd, 0.5);
  await collector.stop();
});

test('an automatic or family selection can resolve after the turn starts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-late-resolution-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const collector = new TelemetryCollector(store, {
    snapshot: async () => {
      throw new Error('unused');
    },
  });
  for (const [model, stale] of [
    ['auto', 'claude-opus-5-5'],
    ['fable', 'claude-fable-5-1'],
  ] as const) {
    const start = fakeAgent({
      id: model,
      provider: 'claude',
      model,
      activeTurn: { turnId: 't1', startedAt: null },
      runtimeInfo: { provider: 'claude', sessionId: 'session', model: stale },
    });
    collector.observeAgent(start);
    collector.observeAgent({
      ...start,
      status: 'idle',
      activeTurn: undefined,
      runtimeInfo: { provider: 'claude', sessionId: 'session', model: 'claude-fable-5-2' },
      lastUsage: { inputTokens: 5, cachedInputTokens: 40, outputTokens: 20, totalCostUsd: 0.1 },
    });
    assert.equal(store.state.recentEvents.at(-1)?.model, 'claude-fable-5-2');
  }
  await collector.stop();
});

test('a reload during a Claude turn cannot subtract the previous result from the new turn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'evo-in-flight-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.open();
  const old = fakeAgent({
    id: 'a',
    provider: 'claude',
    model: 'claude-opus-5-5',
    activeTurn: { turnId: 'old', startedAt: null },
    lastUsage: { inputTokens: 5, cachedInputTokens: 40, outputTokens: 20, totalCostUsd: 1 },
  });
  const collector = new TelemetryCollector(store, { snapshot: async () => old });
  collector.observeAgent(old);
  await collector.stop();
  const reopened = new TelemetryStore(dir);
  await reopened.open();
  const running = {
    ...old,
    model: 'claude-fable-5-2',
    activeTurn: { turnId: 'new', startedAt: null },
  };
  const fresh = new TelemetryCollector(reopened, { snapshot: async () => running });
  fresh.observeAgent(running, { seedOnly: true });
  fresh.observeAgent({
    ...running,
    lastUsage: { inputTokens: 10, cachedInputTokens: 80, outputTokens: 40, totalCostUsd: 2 },
  });
  const summary = fresh.dashboard(true, { period: 'day', model: 'claude-fable-5-2' }).summary;
  assert.equal(summary.totalTokens, 130);
  assert.equal(summary.turns, 1);
  assert.equal(summary.costUsd, 1);
  await fresh.stop();
});
