import assert from 'node:assert/strict';
import test from 'node:test';
import { PRICE_DATE, PRICE_REVISION, PRICE_ROWS } from './prices.generated';
import { estimateUsageCost, resolveModelPrice } from './pricing';

test('every public price is addressable by vendor and model, including dated models', () => {
  assert.match(PRICE_REVISION, /^[0-9a-f]{40}$/);
  assert.match(PRICE_DATE, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Set(PRICE_ROWS.map(([p, m]) => p + '/' + m)).size, PRICE_ROWS.length);
  for (const [provider, model, input, cached, output] of PRICE_ROWS) {
    const rule = resolveModelPrice(provider, model);
    assert.ok(rule);
    assert.deepEqual(
      [rule.inputPerMillion, rule.cachedInputPerMillion, rule.outputPerMillion],
      [input, cached, output],
    );
    const cost = estimateUsageCost({
      provider,
      model,
      uncachedInputTokens: 1_000_000,
      cachedInputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    if (cached === null) {
      assert.equal(cost.costSource, 'unpriced');
      const noCache = estimateUsageCost({
        provider,
        model,
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 0,
        outputTokens: 0,
      });
      assert.equal(noCache.costSource, 'estimated');
      assert.ok(Math.abs(noCache.costUsd - input) < 1e-6);
    } else {
      assert.equal(cost.costSource, 'estimated');
      assert.ok(Math.abs(cost.costUsd - (input + cached + output)) < 1e-6);
    }
  }
});

test('Paseo aliases resolve exact IDs without inheriting a sibling or foreign vendor price', () => {
  for (const [client, id, key] of [
    ['codex', 'GPT-5.4', 'openai/gpt-5.4'],
    ['opencode', 'openai/gpt-5.4', 'openai/gpt-5.4'],
    ['pi', 'gpt-5.4', 'openai/gpt-5.4'],
    ['copilot', 'gpt-5.4', 'github_copilot/gpt-5.4'],
    ['claude', 'claude-opus-4-6[1m]', 'anthropic/claude-opus-4-6'],
    ['antigravity', 'gemini-4-neon', 'gemini/gemini-4-neon'],
    ['devin', 'swe-1.7', 'cognition/swe-1.7'],
  ]) {
    assert.equal(resolveModelPrice(client, id)?.id, 'builtin:' + key);
  }
  assert.equal(resolveModelPrice('codex', 'gpt-5.4-missing'), null);
  assert.equal(resolveModelPrice('claude', 'openai/gpt-5.4'), null);
  assert.equal(resolveModelPrice('opencode', 'proxy/gpt-5.4'), null);
  assert.equal(resolveModelPrice('unknown', 'gpt-5.4'), null);
  const override = {
    id: 'own',
    provider: 'codex',
    match: 'gpt-5',
    inputPerMillion: 2,
    cachedInputPerMillion: 1,
    outputPerMillion: 3,
  };
  assert.equal(resolveModelPrice('codex', 'gpt-5.4', [override]), override);
});
