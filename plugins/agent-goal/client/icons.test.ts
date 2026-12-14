import assert from 'node:assert/strict';
import test from 'node:test';
import { GOAL_STATUS_ICONS, resolveToneColor, resolveVisualGoalTone } from './icons';
import { engineLabelKey, faultMessageKey, formatProviderName, stateLabelKey } from './labels';

const mockTheme = {
  colors: {
    surface0: '#101014',
    surface1: '#18181f',
    surface2: '#22222c',
    border: '#2f2f3d',
    foreground: '#f4f4f8',
    foregroundMuted: '#9a9ab0',
    accent: '#6e56cf',
    accentForeground: '#ffffff',
    statusSuccess: '#30a46c',
    statusWarning: '#f5a623',
    statusDanger: '#e5484d',
  },
};

test('all 10 status icons obey Paseo inline SVG security constraints', () => {
  const tones = Object.keys(GOAL_STATUS_ICONS) as (keyof typeof GOAL_STATUS_ICONS)[];
  assert.equal(tones.length, 10);
  for (const tone of tones) {
    const { svg } = GOAL_STATUS_ICONS[tone];
    assert.ok(svg.startsWith('<svg '), `${tone} starts with <svg`);
    assert.ok(svg.endsWith('</svg>'), `${tone} ends with </svg>`);
    assert.ok(Buffer.byteLength(svg, 'utf8') < 64 * 1024, `${tone} under 64 KiB`);
    assert.ok(!/<(script|style|foreignObject)/i.test(svg), `${tone} has no forbidden elements`);
    assert.ok(!/\bon[a-z]+\s*=/i.test(svg), `${tone} has no inline event handlers`);
    assert.ok(!/javascript:/i.test(svg), `${tone} has no javascript: URLs`);
  }
});

test('resolveVisualGoalTone and resolveToneColor map all goal states accurately', () => {
  assert.equal(resolveVisualGoalTone({ state: null }), 'idle');
  assert.equal(resolveVisualGoalTone({ state: null, hasHandoff: true }), 'handoff');
  assert.equal(resolveVisualGoalTone({ state: 'active', hasWarning: true }), 'warning');
  assert.equal(resolveVisualGoalTone({ state: 'paused', interrupted: true }), 'interrupted');
  assert.equal(resolveVisualGoalTone({ state: 'blocked' }), 'blocked');
  assert.equal(resolveVisualGoalTone({ state: 'usage_limited' }), 'usage_limited');
  assert.equal(resolveVisualGoalTone({ state: 'budget_limited' }), 'budget_limited');

  assert.equal(resolveToneColor('active', mockTheme), '#30a46c');
  assert.equal(resolveToneColor('blocked', mockTheme), '#e5484d');
  assert.equal(resolveToneColor('budget_limited', mockTheme), '#e5484d');
  assert.equal(resolveToneColor('usage_limited', mockTheme), '#f5a623');
  assert.equal(resolveToneColor('paused', mockTheme), '#f5a623');
  assert.equal(resolveToneColor('complete', mockTheme), '#6e56cf');
});

test('labels map engines, faults, and Paseo provider IDs consistently', () => {
  assert.equal(stateLabelKey('active'), 'stateActive');
  assert.equal(stateLabelKey('usage_limited'), 'stateUsageLimited');
  assert.equal(stateLabelKey('budget_limited'), 'stateBudgetLimited');
  assert.equal(engineLabelKey('codex-native'), 'engineCodexNative');
  assert.equal(engineLabelKey('claude-native'), 'engineClaudeNative');
  assert.equal(engineLabelKey('antigravity-native'), 'engineAntigravityNative');
  assert.equal(engineLabelKey('plugin-managed'), 'enginePluginManaged');
  assert.equal(faultMessageKey('turn_active'), 'faultTurnActive');
  assert.equal(formatProviderName('claude'), 'Claude Code');
  assert.equal(formatProviderName('antigravity'), 'Antigravity');
  assert.equal(formatProviderName('copilot'), 'GitHub Copilot');
  assert.equal(formatProviderName('muse'), 'Muse Code');
  assert.equal(formatProviderName('omp'), 'Oh My Pi');
});
