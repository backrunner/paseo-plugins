import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { matchClaudeUsage, readClaudeUsage } from './claude-usage';

const now = Date.now();
const sessionId = '12a34567-abcd-4321-9243-000000000001';
const counts = { inputTokens: 10, cachedInputTokens: 120, outputTokens: 30 };
const row = (id: string, model = 'claude-fable-5-2') =>
  JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp: new Date(now).toISOString(),
    message: {
      id,
      model,
      usage: {
        input_tokens: 5,
        cache_read_input_tokens: 60,
        output_tokens: 15,
        cache_creation_input_tokens: 10,
        cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 7 },
      },
    },
  });
const result = { model: 'claude-fable-5-2', cacheWriteTokens: 20, oneHourTokens: 6 };

test('only matching Claude main-loop requests contribute, duplicate blocks are counted once', async () => {
  const lines = [
    row('old', 'claude-opus-5-5'),
    row('x'),
    row('x'),
    JSON.stringify({ ...JSON.parse(row('side')), isSidechain: true }),
    row('y'),
  ].reverse();
  assert.deepEqual(await matchClaudeUsage(lines, sessionId, counts, now), result);
  assert.equal(await matchClaudeUsage(lines, 'other', counts, now), undefined);
  assert.equal(await matchClaudeUsage(lines, sessionId, counts, now + 121000), undefined);
  assert.equal(
    await matchClaudeUsage(lines, sessionId, { ...counts, cachedInputTokens: 125 }, now),
    undefined,
  );
  assert.equal(
    (await matchClaudeUsage([row('x'), row('y', 'claude-opus-5-5')], sessionId, counts, now))
      ?.model,
    'mixed',
  );
});

test('a local check cannot follow session links, read malformed or mismatched data or accept a path as a session ID', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'evo-claude-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.claude', 'projects', '-project');
  await mkdir(dir, { recursive: true });
  const file = join(dir, sessionId + '.jsonl');
  const data = [row('x'), row('y')].join('\n');
  const read = () => readClaudeUsage('/project', sessionId, counts, now, home);
  await writeFile(
    file,
    JSON.stringify({ ...JSON.parse(row('x')), padding: '多'.repeat(95000) }) + '\n' + row('y'),
  );
  assert.deepEqual(await read(), result);
  assert.equal(await readClaudeUsage('/project', '../' + sessionId, counts, now, home), undefined);
  await writeFile(file, data + '\n{"type":"assistant",');
  assert.equal(await read(), undefined);
  await rm(file);
  await writeFile(file + '.other', data);
  await symlink(file + '.other', file);
  assert.equal(await read(), undefined);
});
