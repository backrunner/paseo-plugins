import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildMetadataSummary,
  canResumeGoalState,
  formatElapsedDuration,
  goalObjectiveSchema,
  goalPluginConfigSchema,
  interpolateClientElapsedSeconds,
  isValidGoalObjectiveText,
  metadataSummaryFingerprint,
  parseMetadataSummary,
  summarizeChecklist,
  truncateGraphemes,
  type GoalViewSnapshot,
} from './contracts';

test('formatElapsedDuration formats sub-hour and multi-hour durations cleanly', () => {
  assert.equal(formatElapsedDuration(0), '00:00');
  assert.equal(formatElapsedDuration(59), '00:59');
  assert.equal(formatElapsedDuration(754), '12:34');
  assert.equal(formatElapsedDuration(3665), '1:01:05');
  assert.equal(formatElapsedDuration(-12), '00:00');
});

test('interpolateClientElapsedSeconds is immune to remote daemon clock skew', () => {
  // Paused / non-ticking never advances
  assert.equal(
    interpolateClientElapsedSeconds({
      baselineSeconds: 120,
      isTicking: false,
      receivedAtClientMs: 10_000,
      clientNowMs: 40_000,
    }),
    120,
  );

  // Ticking advances strictly by client elapsed seconds since local receipt
  assert.equal(
    interpolateClientElapsedSeconds({
      baselineSeconds: 125,
      isTicking: true,
      receivedAtClientMs: 10_000,
      clientNowMs: 28_900,
    }),
    143,
  );

  // Slight negative jitter clamps cleanly to baseline
  assert.equal(
    interpolateClientElapsedSeconds({
      baselineSeconds: 125,
      isTicking: true,
      receivedAtClientMs: 10_000,
      clientNowMs: 9_800,
    }),
    125,
  );
});

test('summarizeChecklist, buildMetadataSummary, and metadataSummaryFingerprint remain stable across timestamp ticks', () => {
  const snapshot: GoalViewSnapshot = {
    agentId: 'agent_1',
    provider: 'claude',
    sessionId: '7f9c24f8-89ef-4f9f-9614-6d7f55a7e672',
    preferredEngine: 'claude-native',
    nativeAvailable: true,
    goal: {
      id: 'goal_1',
      objective: 'Ship multi-provider Paseo Goal plugin with modern GUI and full test suite.',
      state: 'active',
      engine: 'claude-native',
    },
    checklist: [
      { id: '1', title: 'Write contracts', status: 'done' },
      { id: '2', title: 'Build GUI', status: 'in_progress' },
      { id: '3', title: 'Verify bundles', status: 'pending' },
    ],
    note: null,
    timer: {
      accumulatedSeconds: 95,
      liveSeconds: 105,
      turnStartedAtMs: 50_000,
      serverNowMs: 60_000,
      isTicking: true,
    },
    handoff: null,
    footerDismissed: false,
    followUpAfterComplete: false,
    pendingDelivery: false,
  };

  const stats = summarizeChecklist(snapshot.checklist);
  assert.deepEqual(stats, {
    done: 1,
    total: 3,
    inProgressTitle: 'Build GUI',
  });

  const summary1 = buildMetadataSummary(snapshot, 60_000);
  const summary2 = buildMetadataSummary(
    {
      ...snapshot,
      timer: { ...snapshot.timer, liveSeconds: 109, serverNowMs: 64_000 },
    },
    64_000,
  );
  assert.equal(summary1.hasGoal, true);
  assert.equal(summary1.checklistDone, 1);
  assert.equal(summary1.checklistTotal, 3);
  assert.equal(summary1.currentStep, 'Build GUI');
  assert.equal(summary1.isTicking, true);
  assert.deepEqual(parseMetadataSummary(summary1), summary1);
  assert.equal(metadataSummaryFingerprint(summary1), metadataSummaryFingerprint(summary2));
});

test('isValidGoalObjectiveText preserves multiline Markdown and rejects reserved native /goal command words', () => {
  assert.equal(
    isValidGoalObjectiveText('Verify unit tests pass\n\n- Check types\n- Check UI'),
    true,
  );
  assert.equal(goalObjectiveSchema.safeParse('Line 1\n\nLine 2').success, true);

  for (const reserved of ['pause', 'RESUME', 'clear', 'stop', 'off', 'reset', 'none', 'Cancel']) {
    assert.equal(isValidGoalObjectiveText(reserved), false, `rejects ${reserved}`);
  }
  assert.equal(isValidGoalObjectiveText('   '), false);
  assert.equal(isValidGoalObjectiveText('bad\u0007control'), false);
});

test('canResumeGoalState handles paused, blocked, usage_limited, and budget_limited across engines', () => {
  assert.equal(canResumeGoalState('paused', 'codex-native'), true);
  assert.equal(canResumeGoalState('blocked', 'claude-native'), true);
  assert.equal(canResumeGoalState('blocked', 'opencode-native'), false);
  assert.equal(canResumeGoalState('usage_limited', 'codex-native'), true);
  assert.equal(canResumeGoalState('usage_limited', 'claude-native'), false);
  assert.equal(canResumeGoalState('budget_limited', 'codex-native'), false);
  assert.equal(canResumeGoalState('complete', 'plugin-managed'), false);

  const defaults = goalPluginConfigSchema.parse({});
  assert.equal(defaults.showComposerPill, true);
  assert.equal(defaults.showChatFooter, true);
  assert.equal(defaults.showWorkspaceBadge, true);
  assert.equal(defaults.autoFallbackToPluginGoal, true);
  assert.equal(defaults.notifyOnGoalBlockedOrDone, true);
});
