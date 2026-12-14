import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspectAntigravityTimelineGoal } from './antigravity-adapter';
import { inspectClaudeTranscriptGoal } from './claude-adapter';
import { readCodexSqliteGoal, resolveCodexSqliteDir } from './codex-adapter';
import {
  buildHandoffAndSummaryPatch,
  buildStaleMetadataCleanupPatch,
  reconcileTimerState,
} from './metadata-store';
import { readTopLevelTomlString } from './toml-lite';

test('readTopLevelTomlString parses top-level keys and ignores table sections', () => {
  const sample = `
# Codex config
model = "gpt-5.4"
sqlite_home = "/custom/codex/sqlite" # inline comment

[profiles.other]
sqlite_home = "/ignored/section/path"
`;
  assert.equal(readTopLevelTomlString(sample, 'sqlite_home'), '/custom/codex/sqlite');
  assert.equal(
    readTopLevelTomlString("sqlite_home = 'C:\\\\codex\\\\db'\n", 'sqlite_home'),
    'C:\\\\codex\\\\db',
  );
  assert.equal(
    readTopLevelTomlString('[section]\nsqlite_home = "/nope"\n', 'sqlite_home'),
    undefined,
  );
});

test('readCodexSqliteGoal reads active, usage_limited, and budget_limited rows from goals_1.sqlite', async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'agent-goal-codex-'));
  try {
    const codexHome = join(tmpDir, 'codex-home');
    const customSqlite = join(tmpDir, 'sqlite-store');
    await mkdir(codexHome, { recursive: true });
    await mkdir(customSqlite, { recursive: true });

    await writeFile(
      join(codexHome, 'config.toml'),
      `sqlite_home = "${customSqlite.replace(/\\/g, '\\\\')}"\n`,
      'utf8',
    );

    const resolvedDir = await resolveCodexSqliteDir({ CODEX_HOME: codexHome }, tmpDir);
    assert.equal(resolvedDir, customSqlite);

    const db = new DatabaseSync(join(customSqlite, 'goals_1.sqlite'));
    db.exec(`
      CREATE TABLE thread_goals (
        thread_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        time_used_seconds INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    const insert = db.prepare(
      `INSERT INTO thread_goals (thread_id, goal_id, objective, status, time_used_seconds, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insert.run('thread_abc', 'goal_xyz', 'Ship release v1.0', 'active', 342, 1_700_000_000_000);
    insert.run(
      'thread_quota',
      'goal_q',
      'Nightly benchmark',
      'usage_limited',
      900,
      1_700_000_050_000,
    );
    insert.run('thread_budget', 'goal_b', 'Fuzz suite', 'budget_limited', 1800, 1_700_000_090_000);
    db.close();

    const active = await readCodexSqliteGoal(resolvedDir, 'thread_abc');
    assert.equal(active.goal?.state, 'active');
    assert.equal(active.nativeSeconds, 342);

    const usageLimited = await readCodexSqliteGoal(resolvedDir, 'thread_quota');
    assert.equal(usageLimited.goal?.state, 'usage_limited');
    assert.equal(usageLimited.nativeSeconds, 900);

    const budgetLimited = await readCodexSqliteGoal(resolvedDir, 'thread_budget');
    assert.equal(budgetLimited.goal?.state, 'budget_limited');

    const missing = await readCodexSqliteGoal(resolvedDir, 'thread_other');
    assert.equal(missing.goal, null);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('inspectClaudeTranscriptGoal parses multi-chunk JSONL transcripts and ignores stale paused metadata when transcript is absent', async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'agent-goal-claude-'));
  try {
    const cwd = join(tmpDir, 'workspace');
    const configDir = join(tmpDir, 'claude-cfg');
    await mkdir(cwd, { recursive: true });

    const sessionId = '11111111-2222-4333-8444-555555555555';
    const goalUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const clearUuid = '99999999-8888-4777-8666-555555555555';

    const controller = new AbortController();

    // Before transcript exists, stale pausedRecord must not resurrect a phantom goal
    const emptyRead = await inspectClaudeTranscriptGoal({
      cwd,
      claudeConfigDir: configDir,
      sessionId,
      signal: controller.signal,
      pausedRecord: {
        id: goalUuid,
        objective: 'Phantom paused goal',
        state: 'paused',
        engine: 'claude-native',
      },
    });
    assert.equal(emptyRead.goal, null);

    const projectsDir = join(configDir, 'projects', 'custom-slug');
    await mkdir(projectsDir, { recursive: true });
    const transcriptPath = join(projectsDir, `${sessionId}.jsonl`);

    const paddingNoise = JSON.stringify({
      type: 'assistant',
      text: 'x'.repeat(72_000),
    });
    const multilineObjective = 'Finish all unit tests\n\n- Verify adapters\n- Verify UI';
    const startSentinel = JSON.stringify({
      type: 'attachment',
      uuid: goalUuid,
      sessionId,
      isSidechain: false,
      attachment: {
        type: 'goal_status',
        condition: multilineObjective,
        met: false,
        sentinel: true,
      },
    });
    const blockedRecord = JSON.stringify({
      type: 'attachment',
      uuid: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      sessionId,
      isSidechain: false,
      attachment: {
        type: 'goal_status',
        condition: multilineObjective,
        met: false,
        failed: true,
        reason: 'Waiting on staging credentials',
      },
    });

    await writeFile(
      transcriptPath,
      `${startSentinel}\n${paddingNoise}\n${blockedRecord}\n`,
      'utf8',
    );

    const blockedRead = await inspectClaudeTranscriptGoal({
      cwd,
      claudeConfigDir: configDir,
      sessionId,
      signal: controller.signal,
    });

    assert.equal(blockedRead.goal?.id, goalUuid);
    assert.equal(blockedRead.goal?.objective, multilineObjective);
    assert.equal(blockedRead.goal?.state, 'blocked');
    assert.equal(blockedRead.goal?.nativeReason, 'Waiting on staging credentials');

    const clearSentinel = JSON.stringify({
      type: 'attachment',
      uuid: clearUuid,
      sessionId,
      isSidechain: false,
      attachment: {
        type: 'goal_status',
        condition: multilineObjective,
        met: true,
        sentinel: true,
      },
    });
    await writeFile(
      transcriptPath,
      `${startSentinel}\n${paddingNoise}\n${clearSentinel}\n`,
      'utf8',
    );

    const pausedRead = await inspectClaudeTranscriptGoal({
      cwd,
      claudeConfigDir: configDir,
      sessionId,
      signal: controller.signal,
      pausedRecord: {
        id: goalUuid,
        objective: multilineObjective,
        state: 'paused',
        engine: 'claude-native',
      },
    });
    assert.equal(pausedRead.goal?.state, 'paused');
    assert.equal(pausedRead.goal?.id, goalUuid);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('inspectAntigravityTimelineGoal detects running, completed, and early-interrupted /goal turns', async () => {
  const sessionId = 'ag_sess_1';
  let agentRunning = true;
  let assistantText = 'Working on step 1...';

  const fakeAgentRef = {
    timeline: {
      async refetch() {
        return {
          epoch: 1,
          activeSegmentStartSeq: 1,
          error: null,
          staleCursor: false,
          gap: false,
          hasOlder: false,
          startCursor: { seq: 1 },
          entries: [
            {
              provider: 'antigravity',
              turnId: 'acp:turn-1',
              seqStart: 1,
              item: { type: 'user_message', text: '/goal Refactor payment service' },
            },
            {
              provider: 'antigravity',
              turnId: 'acp:turn-1',
              seqStart: 2,
              item: { type: 'assistant_message', text: assistantText },
            },
          ],
        };
      },
    },
    async refresh() {
      return {
        agent: {
          provider: 'antigravity',
          status: agentRunning ? 'running' : 'idle',
          runtimeInfo: { sessionId },
          activeTurn: agentRunning ? { turnId: 'acp:turn-1' } : null,
          metadata: {},
        },
      };
    },
  };

  const signal = new AbortController().signal;

  const running = await inspectAntigravityTimelineGoal({
    agentRef: fakeAgentRef as never,
    sessionId,
    signal,
  });
  assert.equal(running.goal?.state, 'active');

  agentRunning = false;
  const interrupted = await inspectAntigravityTimelineGoal({
    agentRef: fakeAgentRef as never,
    sessionId,
    signal,
  });
  assert.equal(interrupted.goal?.state, 'paused');
  assert.equal(interrupted.goal?.interrupted, true);

  assistantText = 'All refactoring verified.\n<!-- GOAL_COMPLETE -->';
  const completed = await inspectAntigravityTimelineGoal({
    agentRef: fakeAgentRef as never,
    sessionId,
    signal,
  });
  assert.equal(completed.goal?.state, 'complete');
});

test('reconcileTimerState commits pre-edit turn seconds, ticks immediately on newly launched turns, and suppresses redundant summary writes', () => {
  const goal1 = {
    id: 'g1',
    objective: 'Audit database migrations',
    state: 'active' as const,
    engine: 'antigravity-native' as const,
  };

  // Start goal from idle -> Antigravity launches turn at t=2_000 -> immediately ticking!
  const step1 = reconcileTimerState({
    previous: null,
    goal: goal1,
    sessionKey: 'antigravity.s1',
    turnStartedAtMs: 2_000,
    nowMs: 2_200,
    intent: { kind: 'reset' },
  });
  assert.equal(step1.view.isTicking, true);
  assert.equal(step1.view.turnStartedAtMs, 2_000);

  // Mid-turn pause at t=32_000 stops turn (turnStartedAtMs becomes null, preEditTurnStartMs was 2_000)
  const pausedGoal = { ...goal1, state: 'paused' as const };
  const step2 = reconcileTimerState({
    previous: step1.nextStored,
    goal: pausedGoal,
    sessionKey: 'antigravity.s1',
    turnStartedAtMs: null,
    nowMs: 32_000,
    intent: { kind: 'carry', preEditTurnStartMs: 2_000 },
  });
  assert.equal(step2.view.accumulatedSeconds, 30);
  assert.equal(step2.view.isTicking, false);

  // Resume at t=50_000 launches new turn g2 -> carries 30s AND immediately starts ticking!
  const resumedGoal = { ...goal1, id: 'g2', state: 'active' as const };
  const step3 = reconcileTimerState({
    previous: step2.nextStored,
    goal: resumedGoal,
    sessionKey: 'antigravity.s1',
    turnStartedAtMs: 50_000,
    nowMs: 50_500,
    intent: { kind: 'carry', preEditTurnStartMs: null },
  });
  assert.equal(step3.view.accumulatedSeconds, 30);
  assert.equal(step3.view.isTicking, true);

  // Summary patch does not re-write metadata when only liveSeconds/nowMs advanced mid-turn
  const snapshot1 = {
    agentId: 'a1',
    provider: 'antigravity',
    sessionId: 's1',
    preferredEngine: 'antigravity-native' as const,
    nativeAvailable: true,
    goal: resumedGoal,
    checklist: [],
    note: null,
    timer: step3.view,
    handoff: null,
    footerDismissed: false,
    followUpAfterComplete: false,
    pendingDelivery: false,
  };
  const firstPatch = buildHandoffAndSummaryPatch({
    snapshot: snapshot1,
    existingMetadata: {},
    nowMs: 50_500,
  });
  assert.ok('agent-goal.summary' in firstPatch);

  const secondPatch = buildHandoffAndSummaryPatch({
    snapshot: {
      ...snapshot1,
      timer: { ...step3.view, liveSeconds: 38, serverNowMs: 58_500 },
    },
    existingMetadata: firstPatch,
    nowMs: 58_500,
  });
  assert.deepEqual(secondPatch, {});

  // Storage efficiency: timer stores only 16-char hash (never full objective), empty sessions write 0 bytes,
  // clearing a goal deletes summary key, and stale session keys are pruned automatically.
  assert.equal(step3.nextStored?.objective, undefined);
  assert.equal(step3.nextStored?.objectiveHash?.length, 16);

  const emptySessionPatch = buildHandoffAndSummaryPatch({
    snapshot: { ...snapshot1, goal: null },
    existingMetadata: {},
    nowMs: 60_000,
  });
  assert.deepEqual(emptySessionPatch, {});

  const clearedSessionPatch = buildHandoffAndSummaryPatch({
    snapshot: { ...snapshot1, goal: null },
    existingMetadata: firstPatch,
    nowMs: 60_000,
  });
  assert.equal(clearedSessionPatch['agent-goal.summary'], null);

  const staleCleanup = buildStaleMetadataCleanupPatch({
    existingMetadata: {
      'agent-goal.checklist.antigravity.old_sess': { goalId: 'old', items: [] },
      'agent-goal.checklist.antigravity.s1': { goalId: 'g2', items: [] },
      'agent-goal.claude.paused.old_uuid': { id: 'old' },
      'unrelated.plugin.key': 'keep',
    },
    activeScopeKey: 'antigravity.s1',
    activeSessionId: 's1',
  });
  assert.deepEqual(staleCleanup, {
    'agent-goal.checklist.antigravity.old_sess': null,
    'agent-goal.claude.paused.old_uuid': null,
  });
});
