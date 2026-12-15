import assert from 'node:assert/strict';
import test from 'node:test';
import { priceRows, renderPrices } from './update-evo-prices.mjs';

const model = {
  litellm_provider: 'openai',
  mode: 'chat',
  input_cost_per_token: 0.0000028,
  output_cost_per_token: 0.000012,
};

test('Evo prices convert USD per token, preserving unknown and zero cache prices', () => {
  const catalog = {
    'openai/GPT-5': model,
    'gpt-5': model,
    other: { ...model, mode: 'responses', cache_read_input_token_cost: 0 },
    incomplete: { ...model, output_cost_per_token: null },
    'foo-audio': model,
    'ft:custom': model,
    foreign: { ...model, litellm_provider: 'unrelated' },
    embed: { ...model, mode: 'embedding' },
  };
  const expected = [
    ['openai', 'gpt-5', 2.8, null, 12],
    ['openai', 'other', 2.8, 0, 12],
  ];
  assert.deepEqual(priceRows(catalog), expected);
  assert.deepEqual(priceRows(Object.fromEntries(Object.entries(catalog).reverse())), expected);
});

test('Evo prices skip ambiguous aliases and reject malformed or partial imports', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.deepEqual(
    priceRows({ foo: model, 'openai/foo': { ...model, input_cost_per_token: 0 } }),
    [],
  );
  assert.equal(warn.mock.callCount(), 1);
  for (const rate of [-1, '0', NaN, Infinity, 500]) {
    assert.throws(
      () => priceRows({ foo: { ...model, cache_read_input_token_cost: rate } }),
      /Invalid token rate/,
    );
  }
  assert.throws(() => renderPrices({ foo: model }, 'x', '2026-12-15'), /Incomplete catalog/);
});
