import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  DEFAULT_GOAL_PLUGIN_CONFIG,
  SUMMARY_METADATA_KEY,
  parseMetadataSummary,
  type GoalPluginConfig,
} from '../shared/contracts';
import { GoalCoordinator, buildGoalManagerTool } from './goal-coordinator';

function createFakePaseoHarness(options: {
  cwd: string;
  codexHome?: string;
  claudeConfigDir?: string;
  initialProvider?: string;
  initialSessionId?: string;
  nativeGoalAvailable?: boolean;
  beforeWrite?: (patch: Record<string, unknown>) => void;
}) {
  let provider = options.initialProvider ?? 'codex';
  let sessionId: string | null = options.initialSessionId ?? 'thread_1';
  let status: 'idle' | 'running' = 'idle';
  let activeTurn: { turnId: string; startedAt: string } | null = null;
  let reloadCount = 0;
  const metadata: Record<string, unknown> = {};
  const sentPrompts: { text: string; options?: Record<string, unknown> }[] = [];
  const antigravityEntries: {
    provider: string;
    turnId: string;
    seqStart: number;
    item: { type: string; text: string };
  }[] = [];

  let codexDbPath: string | null = null;
  if (options.codexHome) {
    codexDbPath = join(options.codexHome, 'goals_1.sqlite');
    const db = new DatabaseSync(codexDbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS thread_goals (
        thread_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        time_used_seconds INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    db.close();
  }

  const writeCodexRow = (
    row: { id: string; objective: string; status: string; seconds: number } | null,
  ) => {
    if (!codexDbPath || !sessionId) return;
    const db = new DatabaseSync(codexDbPath);
    if (!row) {
      db.prepare('DELETE FROM thread_goals WHERE thread_id = ?').run(sessionId);
    } else {
      db.prepare(
        `INSERT OR REPLACE INTO thread_goals
         (thread_id, goal_id, objective, status, time_used_seconds, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(sessionId, row.id, row.objective, row.status, row.seconds, Date.now());
    }
    db.close();
  };

  const appendClaudeTranscript = async (record: Record<string, unknown>) => {
    if (!options.claudeConfigDir || !sessionId) return;
    const dir = join(options.claudeConfigDir, 'projects', 'test-proj');
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${sessionId}.jsonl`);
    await writeFile(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'a' });
  };

  let lastCodexRow: { id: string; objective: string; status: string; seconds: number } | null =
    null;
  let lastClaudeCondition: string | null = null;

  const paseo = {
    config: {
      async get() {
        return {
          config: {
            providers: {
              codex: { env: options.codexHome ? { CODEX_HOME: options.codexHome } : {} },
              claude: {
                env: options.claudeConfigDir ? { CLAUDE_CONFIG_DIR: options.claudeConfigDir } : {},
              },
              opencode: { env: {} },
            },
          },
        };
      },
    },
    agents: {
      async list() {
        return {
          requestId: 'req_1',
          entries: [
            {
              agent: {
                id: 'agent_1',
                title: 'Primary Agent',
                provider,
                status,
                cwd: options.cwd,
                workspaceId: 'ws_1',
                metadata,
              },
            },
          ],
          pageInfo: { hasMore: false, totalCount: 1 },
        };
      },
      ref(id: string) {
        assert.equal(id, 'agent_1');
        return {
          async refresh() {
            return {
              agent: {
                id: 'agent_1',
                title: 'Primary Agent',
                provider,
                status,
                cwd: options.cwd,
                workspaceId: 'ws_1',
                archivedAt: null,
                providerUnavailable: false,
                runtimeInfo: { sessionId },
                persistence: { sessionId },
                activeTurn,
                attentionReason: null,
                metadata,
              },
            };
          },
          async commands() {
            if (options.nativeGoalAvailable === false) {
              return { commands: [], error: null };
            }
            return {
              commands: [{ name: 'goal', kind: 'command' }],
              error: null,
            };
          },
          async setMetadata(patch: Record<string, unknown>) {
            await options.beforeWrite?.(patch);
            for (const [k, v] of Object.entries(patch)) {
              if (v === null) delete metadata[k];
              else metadata[k] = v;
            }
          },
          async reload() {
            reloadCount += 1;
            status = 'idle';
            activeTurn = null;
          },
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
                entries: antigravityEntries,
              };
            },
          },
          async send(text: string, sendOptions?: Record<string, unknown>) {
            sentPrompts.push({ text, options: sendOptions });
            if (!text.startsWith('/goal ')) return;
            const arg = text.slice('/goal '.length);

            if (provider === 'codex') {
              if (arg === 'clear') {
                lastCodexRow = null;
                writeCodexRow(null);
              } else if (arg === 'pause' && lastCodexRow) {
                lastCodexRow = { ...lastCodexRow, status: 'paused' };
                writeCodexRow(lastCodexRow);
              } else if (arg === 'resume' && lastCodexRow) {
                lastCodexRow = { ...lastCodexRow, status: 'active' };
                writeCodexRow(lastCodexRow);
              } else {
                lastCodexRow = {
                  id: lastCodexRow?.id ?? `codex_goal_${randomUUID().slice(0, 6)}`,
                  objective: arg,
                  status: 'active',
                  seconds: lastCodexRow?.seconds ?? 12,
                };
                writeCodexRow(lastCodexRow);
              }
            } else if (provider === 'claude') {
              if (arg === 'clear') {
                status = 'idle';
                activeTurn = null;
                if (lastClaudeCondition) {
                  await appendClaudeTranscript({
                    type: 'attachment',
                    uuid: randomUUID(),
                    sessionId,
                    isSidechain: false,
                    attachment: {
                      type: 'goal_status',
                      condition: lastClaudeCondition,
                      met: true,
                      sentinel: true,
                    },
                  });
                }
              } else {
                lastClaudeCondition = arg;
                await appendClaudeTranscript({
                  type: 'attachment',
                  uuid: randomUUID(),
                  sessionId,
                  isSidechain: false,
                  attachment: {
                    type: 'goal_status',
                    condition: arg,
                    met: false,
                    sentinel: true,
                  },
                });
              }
            } else if (provider === 'antigravity') {
              const msgId = (sendOptions?.messageId as string) ?? randomUUID();
              const turnId = `acp:${msgId}`;
              const seq = antigravityEntries.length + 1;
              antigravityEntries.push({
                provider: 'antigravity',
                turnId,
                seqStart: seq,
                item: { type: 'user_message', text },
              });
              status = 'running';
              activeTurn = { turnId, startedAt: new Date().toISOString() };
            }
          },
        };
      },
    },
  };

  return {
    paseo: paseo as never,
    metadata,
    sentPrompts,
    writeCodexRow,
    getReloadCount: () => reloadCount,
    setProviderSession(nextProvider: string, nextSessionId: string | null) {
      provider = nextProvider;
      sessionId = nextSessionId;
      status = 'idle';
      activeTurn = null;
    },
    setTurnState(nextStatus: 'idle' | 'running', turnId?: string) {
      status = nextStatus;
      activeTurn =
        nextStatus === 'running' && turnId ? { turnId, startedAt: new Date().toISOString() } : null;
    },
    completeLatestAntigravityTurn(replyText = 'All tasks done.\n<!-- GOAL_COMPLETE -->') {
      const latest = antigravityEntries[antigravityEntries.length - 1];
      if (!latest) return;
      antigravityEntries.push({
        provider: 'antigravity',
        turnId: latest.turnId,
        seqStart: antigravityEntries.length + 1,
        item: { type: 'assistant_message', text: replyText },
      });
      status = 'idle';
      activeTurn = null;
    },
  };
}

test('full goal revisions survive rereads and change even when the preview and counts do not', async (t) => {
  const writes: Record<string, unknown>[] = [];
  const { paseo, metadata } = createFakePaseoHarness({
    cwd: os.tmpdir(),
    initialProvider: 'test',
    beforeWrite: (patch) => writes.push(patch),
  });
  const coordinator = new GoalCoordinator();
  t.after(() => coordinator.dispose());
  const agentId = 'agent_1';
  const prefix = 'x'.repeat(180);
  const summary = () => parseMetadataSummary(metadata[SUMMARY_METADATA_KEY])!;
  const started = await coordinator.mutateRpc(paseo, {
    agentId,
    operation: { type: 'start', objective: prefix + ' A', checklistTitles: ['one', 'two'] },
  });
  assert.ok(started.ok && started.snapshot.goal);
  assert.equal(writes.length, 1);
  const first = summary();
  assert.ok(first.revision);
  assert.equal(started.snapshot.revision, first.revision);
  await coordinator.mutateRpc(paseo, {
    agentId,
    operation: { type: 'replace', objective: prefix + ' B' },
  });
  const second = summary();
  assert.equal(first.objectivePreview, second.objectivePreview);
  assert.notEqual(first.revision, second.revision);
  const [one, two] = started.snapshot.checklist;
  let previous = second;
  for (const checklist of [
    [two, one],
    [{ ...two, detail: 'a note' }, one],
    [{ ...two, detail: 'a note', status: 'blocked' as const }, one],
  ]) {
    const snapshot = await coordinator.reportAgentProgress({
      paseo,
      agentId,
      goalId: started.snapshot.goal.id,
      checklist,
      signal: coordinator.signal,
    });
    const current = summary();
    assert.equal(current.checklistDone, 0);
    assert.equal(current.checklistTotal, 2);
    assert.notEqual(current.revision, previous.revision);
    assert.equal(current.revision, snapshot.revision);
    const count: number = writes.length;
    const reread = await coordinator.inspectRpc(paseo, agentId);
    assert.equal(reread.snapshot?.revision, current.revision);
    assert.equal(writes.length, count, 'reading must not trigger a subscription loop');
    previous = current;
  }
  const active = await coordinator.reportAgentProgress({
    paseo,
    agentId,
    goalId: started.snapshot.goal.id,
    currentStep: 'Review',
    blockerReason: 'Pending provider status',
    signal: coordinator.signal,
  });
  const saved = summary();
  metadata[SUMMARY_METADATA_KEY] = Object.fromEntries(Object.entries(saved).reverse());
  const count = writes.length;
  const again = await coordinator.inspectRpc(paseo, agentId);
  assert.deepEqual(active.note, again.snapshot?.note);
  assert.equal(active.revision, again.snapshot?.revision);
  assert.equal(writes.length, count, 'wire key order must not cause a second metadata write');
});

test('failed metadata commits reject goal edits, progress reports and clearing without publishing partial state', async (t) => {
  let reject = false;
  const { paseo, metadata } = createFakePaseoHarness({
    cwd: os.tmpdir(),
    initialProvider: 'test',
    beforeWrite: () => {
      if (reject) throw new Error('unavailable');
    },
  });
  const coordinator = new GoalCoordinator();
  t.after(() => coordinator.dispose());
  const agentId = 'agent_1';
  const started = await coordinator.mutateRpc(paseo, {
    agentId,
    operation: { type: 'start', objective: 'Original', checklistTitles: ['one'] },
  });
  assert.ok(started.ok && started.snapshot.goal);
  const goalId = started.snapshot.goal.id;
  const saved = structuredClone(metadata);
  reject = true;
  for (const operation of [
    { type: 'replace', objective: 'Unsaved' },
    { type: 'checklist_toggle', itemId: started.snapshot.checklist[0].id, done: true },
    { type: 'clear' },
  ] as const) {
    const result = await coordinator.mutateRpc(paseo, { agentId, operation });
    assert.ok(!result.ok && result.fault === 'write_failed');
    assert.equal(result.snapshot?.revision, started.snapshot.revision);
    assert.deepEqual(metadata, saved);
  }
  await assert.rejects(
    coordinator.reportAgentProgress({
      paseo,
      agentId,
      goalId,
      currentStep: 'Unsaved',
      signal: coordinator.signal,
    }),
    { code: 'write_failed' },
  );
  assert.deepEqual(metadata, saved);
});

test('a goal started during a turn keeps its initial timer and revision on the next read', async (t) => {
  const { paseo, setTurnState } = createFakePaseoHarness({
    cwd: os.tmpdir(),
    initialProvider: 'test',
  });
  const coordinator = new GoalCoordinator();
  t.after(() => coordinator.dispose());
  const agentId = 'agent_1';
  setTurnState('running');
  coordinator.recordTurnStarted(agentId, Date.now() - 60_000);
  const started = await coordinator.mutateRpc(paseo, {
    agentId,
    operation: { type: 'start', objective: 'New objective' },
  });
  assert.ok(started.ok && started.snapshot.revision);
  assert.equal(started.snapshot.timer.liveSeconds, 0);
  const reread = await coordinator.inspectRpc(paseo, agentId);
  assert.ok(reread.ok);
  assert.equal(reread.snapshot.revision, started.snapshot.revision);
  assert.equal(reread.snapshot.timer.accumulatedSeconds, 0);
});

test('a stale edit cannot replace the same goal after another client updated it', async (t) => {
  const { paseo, metadata } = createFakePaseoHarness({ cwd: os.tmpdir(), initialProvider: 'test' });
  const coordinator = new GoalCoordinator();
  t.after(() => coordinator.dispose());
  const agentId = 'agent_1';
  const first = await coordinator.mutateRpc(paseo, {
    agentId,
    operation: { type: 'start', objective: 'First' },
  });
  assert.ok(first.ok && first.snapshot.goal && first.snapshot.revision);
  const base = {
    agentId,
    expectedGoalId: first.snapshot.goal.id,
    expectedRevision: first.snapshot.revision,
  };
  const saved = await coordinator.mutateRpc(paseo, {
    ...base,
    operation: { type: 'replace', objective: 'Second' },
  });
  assert.ok(saved.ok);
  const stale = await coordinator.mutateRpc(paseo, {
    ...base,
    operation: { type: 'replace', objective: 'Stale' },
  });
  assert.ok(!stale.ok && stale.fault === 'goal_conflict');
  assert.equal(stale.snapshot?.goal?.objective, 'Second');
  assert.equal(
    parseMetadataSummary(metadata[SUMMARY_METADATA_KEY])?.revision,
    saved.snapshot.revision,
  );
});

test('a native edit outside Paseo invalidates the displayed revision before a slash command can run', async (t) => {
  const cwd = await mkdtemp(join(os.tmpdir(), 'agent-goal-native-revision-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { paseo, sentPrompts, writeCodexRow } = createFakePaseoHarness({ cwd, codexHome: cwd });
  const coordinator = new GoalCoordinator();
  t.after(() => coordinator.dispose());
  const agentId = 'agent_1';
  const row = { id: 'same-id', status: 'active', seconds: 10, objective: 'First' };
  writeCodexRow(row);
  const first = await coordinator.inspectRpc(paseo, agentId);
  assert.ok(first.ok && first.snapshot.revision);
  writeCodexRow({ ...row, objective: 'Updated in Codex' });
  const stale = await coordinator.mutateRpc(paseo, {
    agentId,
    expectedGoalId: row.id,
    expectedRevision: first.snapshot.revision,
    operation: { type: 'replace', objective: 'Stale' },
  });
  assert.deepEqual(sentPrompts, []);
  assert.ok(!stale.ok && stale.fault === 'goal_conflict');
  assert.equal(stale.snapshot?.goal?.objective, 'Updated in Codex');
  assert.notEqual(stale.snapshot?.revision, first.snapshot.revision);
});

test('an inspection that repairs missing metadata cannot overwrite a simultaneous edit', async (t) => {
  let hold = false;
  let entered!: () => void;
  let finish!: () => void;
  const repairing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { paseo, metadata } = createFakePaseoHarness({
    cwd: os.tmpdir(),
    initialProvider: 'test',
    async beforeWrite() {
      if (!hold) return;
      hold = false;
      entered();
      await gate;
    },
  });
  const coordinator = new GoalCoordinator();
  t.after(() => coordinator.dispose());
  const agentId = 'agent_1';
  await coordinator.mutateRpc(paseo, {
    agentId,
    operation: { type: 'start', objective: 'Initial' },
  });
  delete metadata[SUMMARY_METADATA_KEY];
  hold = true;
  const inspection = coordinator.inspectRpc(paseo, agentId);
  await repairing;
  const edit = coordinator.mutateRpc(paseo, {
    agentId,
    operation: { type: 'replace', objective: 'Latest' },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  finish();
  const [, saved] = await Promise.all([inspection, edit]);
  assert.ok(saved.ok);
  const summary = parseMetadataSummary(metadata[SUMMARY_METADATA_KEY]);
  assert.equal(summary?.objectivePreview, 'Latest');
  assert.equal(summary?.revision, saved.snapshot.revision);
});

test('GoalCoordinator manages Codex, Claude Code, and Antigravity native goals plus cross-provider handoff', async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'agent-goal-coord-'));
  try {
    const codexHome = join(tmpDir, 'codex');
    const claudeDir = join(tmpDir, 'claude');
    await mkdir(codexHome, { recursive: true });
    await mkdir(claudeDir, { recursive: true });

    const claudeSession = randomUUID();
    const harness = createFakePaseoHarness({
      cwd: tmpDir,
      codexHome,
      claudeConfigDir: claudeDir,
      initialProvider: 'claude',
      initialSessionId: claudeSession,
    });

    const coordinator = new GoalCoordinator();
    const tool = buildGoalManagerTool(coordinator);

    // 1. Start native Claude Code goal with initial milestones
    const started = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'start',
        objective: 'Build multi-provider Goal GUI',
        checklistTitles: ['Shared contracts', 'Provider adapters', 'Paseo 0.21 UI'],
      },
    });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    assert.equal(started.snapshot.goal?.engine, 'claude-native');
    assert.equal(started.snapshot.goal?.state, 'active');
    assert.equal(started.snapshot.checklist.length, 3);

    // Report progress via goal_manager agent tool
    const toolRes = await tool.execute(
      {
        operation: {
          type: 'progress',
          goalId: started.snapshot.goal!.id,
          currentStep: 'Implementing Paseo 0.21 UI components',
          checklist: [
            { id: '1', title: 'Shared contracts', status: 'done' },
            { id: '2', title: 'Provider adapters', status: 'done' },
            { id: '3', title: 'Paseo 0.21 UI', status: 'in_progress' },
          ],
        },
      },
      {
        agent: { id: 'agent_1', provider: 'claude' } as never,
        paseo: harness.paseo,
        notifications: { send: async () => ({ status: 'sent' }) } as never,
        signal: new AbortController().signal,
      },
    );
    assert.ok(!toolRes.isError);

    // Append multiline note in Claude Code -> preserves \n\n and keeps currentStep!
    const appendedClaude = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'append',
        addition: 'Verify dark and light themes',
      },
    });
    assert.equal(appendedClaude.ok, true);
    if (!appendedClaude.ok) return;
    assert.equal(
      appendedClaude.snapshot.goal?.objective,
      'Build multi-provider Goal GUI\n\nVerify dark and light themes',
    );
    assert.equal(
      appendedClaude.snapshot.note?.currentStep,
      'Implementing Paseo 0.21 UI components',
    );

    // Pause Claude Code goal (interrupts active turn if running, clears native run, saves paused state)
    harness.setTurnState('running', 'claude_turn_1');
    const paused = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'pause' },
    });
    assert.equal(paused.ok, true);
    if (!paused.ok) return;
    assert.equal(paused.snapshot.goal?.state, 'paused');
    harness.setTurnState('running', 'unrelated-turn');
    const busyResume = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'resume' },
    });
    assert.ok(!busyResume.ok && busyResume.fault === 'turn_active');
    assert.equal(busyResume.snapshot?.goal?.id, paused.snapshot.goal?.id);
    assert.equal(busyResume.snapshot?.goal?.state, 'paused');
    harness.setTurnState('idle');
    const resumed = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'resume' },
    });
    assert.ok(resumed.ok && resumed.snapshot.goal?.state === 'active');
    assert.ok(
      !Object.keys(harness.metadata).some((key) => key.startsWith('agent-goal.claude.paused.')),
    );
    const pausedAgain = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'pause' },
    });
    assert.ok(pausedAgain.ok && pausedAgain.snapshot.goal?.state === 'paused');

    // 2. Switch conversation to Codex -> handoff candidate appears with checklist preserved!
    harness.setProviderSession('codex', 'codex_thread_99');
    const codexInspect = await coordinator.inspectRpc(harness.paseo, 'agent_1');
    assert.equal(codexInspect.ok, true);
    if (!codexInspect.ok) return;
    assert.equal(codexInspect.snapshot.goal, null);
    assert.equal(codexInspect.snapshot.handoff?.fromProvider, 'claude');
    assert.equal(
      codexInspect.snapshot.handoff?.objective,
      'Build multi-provider Goal GUI\n\nVerify dark and light themes',
    );
    assert.equal(codexInspect.snapshot.handoff?.checklist.length, 3);

    // Start Codex goal directly and toggle checklist item
    const codexStarted = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'start',
        objective: 'Verify Codex SQLite integration',
        checklistTitles: ['Check SQLite reader'],
      },
    });
    assert.equal(codexStarted.ok, true);
    if (!codexStarted.ok) return;
    assert.equal(codexStarted.snapshot.goal?.engine, 'codex-native');

    const itemId = codexStarted.snapshot.checklist[0].id;
    const toggled = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'checklist_toggle', itemId, done: true },
    });
    assert.equal(toggled.ok, true);
    if (toggled.ok) {
      assert.equal(toggled.snapshot.checklist[0].status, 'done');
    }

    // 3. Switch conversation to Antigravity -> start, pause (triggers handle.reload()), and resume!
    harness.setProviderSession('antigravity', 'ag_session_7');
    const agStarted = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'start',
        objective: 'Run Antigravity verification suite',
      },
    });
    assert.equal(agStarted.ok, true);
    if (!agStarted.ok) return;
    assert.equal(agStarted.snapshot.goal?.engine, 'antigravity-native');
    assert.equal(agStarted.snapshot.goal?.state, 'active');

    const agPaused = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'pause' },
    });
    assert.equal(agPaused.ok, true);
    if (agPaused.ok) {
      assert.equal(agPaused.snapshot.goal?.state, 'paused');
      assert.equal(harness.getReloadCount(), 1);
    }

    const agResumed = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'resume' },
    });
    assert.equal(agResumed.ok, true);
    if (agResumed.ok) {
      assert.equal(agResumed.snapshot.goal?.state, 'active');
    }

    // Antigravity agent reports a blocker during its active /goal turn -> settles as blocked on turn end
    const agBlocked = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'block',
        reason: 'Need staging confirmation',
        requiredUserAction: 'Confirm staging deployment',
      },
    });
    assert.equal(agBlocked.ok, true);
    harness.setTurnState('idle');
    await coordinator.handleTurnEnded(harness.paseo, 'agent_1');
    const agAfterBlock = await coordinator.inspectRpc(harness.paseo, 'agent_1');
    assert.equal(agAfterBlock.ok, true);
    if (agAfterBlock.ok) {
      assert.equal(agAfterBlock.snapshot.goal?.state, 'blocked');
      assert.equal(agAfterBlock.snapshot.note?.blockerReason, 'Need staging confirmation');
      assert.equal(agAfterBlock.snapshot.note?.requiredUserAction, 'Confirm staging deployment');
    }

    coordinator.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('GoalCoordinator falls back to passive tracked mode when native /goal is unavailable and sends notifications without injecting prompts', async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'agent-goal-fallback-'));
  try {
    const harness = createFakePaseoHarness({
      cwd: tmpDir,
      initialProvider: 'claude',
      initialSessionId: 'non-uuid-or-older-cli',
      nativeGoalAvailable: false,
    });

    const notificationsSent: { title: string; body: string }[] = [];
    const config: GoalPluginConfig = {
      ...DEFAULT_GOAL_PLUGIN_CONFIG,
      autoFallbackToPluginGoal: true,
      notifyOnGoalBlockedOrDone: true,
    };

    const coordinator = new GoalCoordinator({
      getConfig: () => config,
      notifications: {
        async send(payload: { title: string; body: string }) {
          notificationsSent.push({ title: payload.title, body: payload.body });
          return { status: 'sent' as const };
        },
      } as never,
    });

    const started = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'start',
        objective: 'Complete migration without native /goal CLI',
        checklistTitles: ['Step A', 'Step B'],
      },
    });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    assert.equal(started.snapshot.goal?.engine, 'plugin-managed');
    assert.equal(started.snapshot.nativeAvailable, false);

    // Simulate turn start -> turn end -> timer updates passively without injecting any continuation prompt!
    coordinator.recordTurnStarted('agent_1', Date.now() - 5_000);
    await coordinator.handleTurnEnded(harness.paseo, 'agent_1');
    assert.equal(harness.sentPrompts.length, 0);
    const inspectedAfterTurn = await coordinator.inspectRpc(harness.paseo, 'agent_1');
    assert.equal(inspectedAfterTurn.ok, true);
    if (inspectedAfterTurn.ok) {
      assert.ok(inspectedAfterTurn.snapshot.timer.accumulatedSeconds >= 4);
    }

    // Block goal -> notification sent and auto-continue stops
    const blocked = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'block',
        reason: 'Missing production DB schema dump',
        requiredUserAction: 'Provide schema.sql in workspace root',
      },
    });
    assert.equal(blocked.ok, true);
    assert.equal(notificationsSent.length, 1);
    assert.match(notificationsSent[0].title, /Goal blocked/);

    // Complete goal -> completion notification sent & remaining checklist items marked done
    const completed = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'complete',
        summary: 'All migration checks passed',
      },
    });
    assert.equal(completed.ok, true);
    if (completed.ok) {
      assert.equal(completed.snapshot.goal?.state, 'complete');
      assert.ok(completed.snapshot.checklist.every((i) => i.status === 'done'));
    }
    assert.equal(notificationsSent.length, 2);
    assert.match(notificationsSent[1].title, /Goal complete/);

    coordinator.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Completed goals auto-collapse on follow-up turns, support bar dismissal, and let agent clear or update inline without turn interruption', async () => {
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'agent-goal-followup-'));
  try {
    const harness = createFakePaseoHarness({
      cwd: tmpDir,
      initialProvider: 'antigravity',
      initialSessionId: 'ag_followup_1',
    });

    const coordinator = new GoalCoordinator();
    const tool = buildGoalManagerTool(coordinator);
    const signal = new AbortController().signal;

    // 1. Start native Antigravity goal with 2 steps and report active currentStep
    const started = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: {
        type: 'start',
        objective: 'Implement 5 synth preset packs',
        checklistTitles: ['Design Sub & Bass', 'Measure 70 presets'],
      },
    });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    assert.equal(harness.sentPrompts.length, 1);

    await tool.execute(
      {
        operation: {
          type: 'progress',
          goalId: started.snapshot.goal!.id,
          currentStep: 'Currently designing and measuring 70 presets',
          checklist: [
            { id: '1', title: 'Design Sub & Bass', status: 'done' },
            { id: '2', title: 'Measure 70 presets', status: 'in_progress' },
          ],
        },
      },
      {
        agent: { id: 'agent_1', provider: 'antigravity' } as never,
        paseo: harness.paseo,
        notifications: { send: async () => ({ status: 'sent' }) } as never,
        signal,
      },
    );

    // 2. Native /goal turn finishes with <!-- GOAL_COMPLETE -->:
    // stale active currentStep is cleared & unfinished checklist items finalize to 'done'
    harness.completeLatestAntigravityTurn();
    await coordinator.handleTurnEnded(harness.paseo, 'agent_1');

    const completedInspect = await coordinator.inspectRpc(harness.paseo, 'agent_1');
    assert.equal(completedInspect.ok, true);
    if (!completedInspect.ok) return;
    assert.equal(completedInspect.snapshot.goal?.state, 'complete');
    assert.equal(completedInspect.snapshot.note, null);
    assert.ok(completedInspect.snapshot.checklist.every((i) => i.status === 'done'));
    assert.equal(completedInspect.snapshot.footerDismissed, false);
    assert.equal(completedInspect.snapshot.followUpAfterComplete, false);

    // 3. User sends a normal follow-up message -> handleTurnStarted auto-collapses completed footer bar
    harness.setTurnState('running', 'acp:followup-turn-2');
    await coordinator.handleTurnStarted(harness.paseo, 'agent_1', harness.metadata);

    const duringFollowUp = await coordinator.inspectRpc(harness.paseo, 'agent_1');
    assert.equal(duringFollowUp.ok, true);
    if (!duringFollowUp.ok) return;
    assert.equal(duringFollowUp.snapshot.goal?.state, 'complete');
    assert.equal(duringFollowUp.snapshot.footerDismissed, true);
    assert.equal(duringFollowUp.snapshot.followUpAfterComplete, true);

    // 4. Agent proactively appends follow-up scope via goal_manager WITHOUT interrupting turn or sending /goal
    const appendRes = await tool.execute(
      {
        operation: {
          type: 'append',
          addition: 'Add 4 Acid Bass variations in follow-up',
        },
      },
      {
        agent: { id: 'agent_1', provider: 'antigravity' } as never,
        paseo: harness.paseo,
        notifications: { send: async () => ({ status: 'sent' }) } as never,
        signal,
      },
    );
    assert.ok(!appendRes.isError);
    assert.equal(
      harness.sentPrompts.length,
      1,
      'no extra /goal chat command injected during follow-up',
    );

    const reopenedInspect = await coordinator.inspectRpc(harness.paseo, 'agent_1');
    assert.equal(reopenedInspect.ok, true);
    if (!reopenedInspect.ok) return;
    assert.equal(reopenedInspect.snapshot.goal?.state, 'active');
    assert.equal(reopenedInspect.snapshot.goal?.engine, 'plugin-managed');
    assert.equal(reopenedInspect.snapshot.footerDismissed, false);
    assert.match(reopenedInspect.snapshot.goal?.objective ?? '', /Add 4 Acid Bass variations/);

    // Complete follow-up goal with summary, then dismiss footer, then agent proactively clears it
    await tool.execute(
      {
        operation: {
          type: 'complete',
          summary: 'Added and verified 4 Acid Bass presets',
        },
      },
      {
        agent: { id: 'agent_1', provider: 'antigravity' } as never,
        paseo: harness.paseo,
        notifications: { send: async () => ({ status: 'sent' }) } as never,
        signal,
      },
    );
    const dismissed = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'dismiss_footer' },
    });
    assert.equal(dismissed.ok, true);
    if (dismissed.ok) {
      assert.equal(dismissed.snapshot.goal?.id, reopenedInspect.snapshot.goal?.id);
      assert.equal(dismissed.snapshot.footerDismissed, true);
      assert.equal(dismissed.snapshot.note?.currentStep, 'Added and verified 4 Acid Bass presets');
    }
    const remote = await coordinator.inspectRpc(harness.paseo, 'agent_1');
    assert.equal(remote.snapshot?.goal?.id, reopenedInspect.snapshot.goal?.id);
    assert.equal(remote.snapshot?.footerDismissed, true);

    const busyStart = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'start', objective: 'Run after the current turn' },
    });
    assert.ok(!busyStart.ok && busyStart.fault === 'turn_active');
    assert.equal(busyStart.snapshot?.goal?.id, remote.snapshot?.goal?.id);
    assert.equal(busyStart.snapshot?.footerDismissed, true);
    assert.equal(busyStart.snapshot?.note?.currentStep, remote.snapshot?.note?.currentStep);

    const clearedByAgent = await tool.execute(
      {
        operation: { type: 'clear' },
      },
      {
        agent: { id: 'agent_1', provider: 'antigravity' } as never,
        paseo: harness.paseo,
        notifications: { send: async () => ({ status: 'sent' }) } as never,
        signal,
      },
    );
    assert.ok(!clearedByAgent.isError);
    const afterClear = await coordinator.inspectRpc(harness.paseo, 'agent_1');
    assert.equal(afterClear.ok, true);
    if (afterClear.ok) {
      assert.equal(afterClear.snapshot.goal, null);
    }

    harness.setTurnState('idle');
    const next = await coordinator.mutateRpc(harness.paseo, {
      agentId: 'agent_1',
      operation: { type: 'start', objective: 'Start fresh' },
    });
    assert.ok(next.ok && next.snapshot.goal?.engine === 'antigravity-native');
    assert.ok(
      !Object.keys(harness.metadata).some((key) => key.startsWith('agent-goal.native-cleared.')),
    );

    coordinator.dispose();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
