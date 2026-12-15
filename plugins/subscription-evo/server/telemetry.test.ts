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

    // 5) Claude cumulative monotonic delta + SDK reported totalCostUsd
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
    assert.equal(claudeDash.summary.uncachedInputTokens, 120);
    assert.equal(claudeDash.summary.cachedInputTokens, 250_000);
    assert.equal(claudeDash.summary.outputTokens, 3_500);
    assert.equal(claudeDash.summary.costUsd, 1.25);
    assert.equal(claudeDash.summary.reportedCostUsd, 1.25);
    assert.equal(claudeDash.summary.turns, 2);

    // Verify persistence across reopen
    await collector.stop();
    const reopened = new TelemetryStore(dir, () => clock);
    await reopened.open();
    const reloaded = new TelemetryCollector(reopened, bridge, () => clock);
    const reloadedDash = reloaded.dashboard(true, { period: 'day' });
    assert.equal(reloadedDash.summary.totalTokens, 163_741 + 253_620);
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
    assert.equal(collector.dashboard(true, { period: 'day' }).summary.totalTokens, 55);
  } finally {
    await rename(dir + '-moved', dir);
    await collector.stop();
  }
});
