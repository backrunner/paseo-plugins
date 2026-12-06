import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { secureWriteToolInputSchema, validateToolInputSemantics } from '../shared/contracts';
import {
  applyDotenvUpdates,
  applyJsonUpdates,
  applyTemplateSubstitution,
  executeSecureWrite,
  formatDotenvValue,
  prepareWritePreview,
  redactSecretValues,
} from './writers';

test('formatDotenvValue quotes special characters safely without corrupting secrets', () => {
  assert.equal(formatDotenvValue('sk-proj-12345_abc'), 'sk-proj-12345_abc');
  assert.equal(formatDotenvValue('p@ss with spaces # comment'), '"p@ss with spaces # comment"');
  assert.equal(formatDotenvValue('abc$HOME`id`'), "'abc$HOME`id`'");
  assert.equal(formatDotenvValue('line1\nline2"quoted"'), '"line1\\nline2\\"quoted\\""');
  assert.equal(formatDotenvValue(''), '""');
});

test('applyDotenvUpdates preserves comments, export prefix, multiline values, and CRLF', () => {
  const existing = [
    '# App secrets',
    'export EXISTING="old value"',
    'MULTILINE="line 1',
    'line 2"',
    'KEEP_ME=hello',
    '',
  ].join('\r\n');

  const updated = applyDotenvUpdates(existing, [
    { key: 'EXISTING', value: 'new-secret' },
    { key: 'MULTILINE', value: 'single' },
    { key: 'ADDED_KEY', value: 'with space' },
  ]);

  assert.equal(
    updated,
    [
      '# App secrets',
      'export EXISTING=new-secret',
      'MULTILINE=single',
      'KEEP_ME=hello',
      'ADDED_KEY="with space"',
      '',
    ].join('\r\n'),
  );
});

test('applyJsonUpdates preserves existing keys, indentation, and creates nested objects', () => {
  const existing = '{\n    "existing": true,\n    "providers": {\n        "other": 1\n    }\n}\n';
  const next = applyJsonUpdates(existing, [
    { segments: ['providers', 'openai', 'apiKey'], value: 'sk-test-123' },
  ]);
  const parsed = JSON.parse(next);
  assert.deepEqual(parsed, {
    existing: true,
    providers: {
      other: 1,
      openai: { apiKey: 'sk-test-123' },
    },
  });
  assert.ok(next.includes('\n    "existing"'), 'Preserves 4-space indentation');
});

test('applyTemplateSubstitution performs single-pass substitution without $ or cross-field injection', () => {
  const template = 'key_a: {{A}}\nkey_b: {{B}}\nliteral: {{UNRELATED}}\n';
  const rendered = applyTemplateSubstitution(
    template,
    {
      A: 'val-$&-$$-{{B}}',
      B: 'real-secret-b',
    },
    ['A', 'B'],
  );
  assert.equal(rendered, 'key_a: val-$&-$$-{{B}}\nkey_b: real-secret-b\nliteral: {{UNRELATED}}\n');
});

test('executeSecureWrite writes atomically with 0600 permissions for new files and respects overwrite', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'secure-write-writers-'));
  try {
    const envPath = path.join(dir, 'nested', '.env.local');
    const envInput = secureWriteToolInputSchema.parse({
      path: 'nested/.env.local',
      mode: 'dotenv',
      reason: 'Add OpenAI key',
      fields: [{ id: 'OPENAI_API_KEY', label: 'OpenAI Key' }],
    });
    const envSem = validateToolInputSemantics(envInput);
    assert.equal(envSem.ok, true);
    if (!envSem.ok) return;

    const preview = await prepareWritePreview(envInput, envSem.plan, envPath, false);
    assert.equal(preview.previewEntries[0].action, 'add');

    const res = await executeSecureWrite(
      envInput,
      envSem.plan,
      envPath,
      { OPENAI_API_KEY: 'sk-super-secret' },
      { newFileMode: '0600' },
    );
    assert.equal(res.createdFile, true);
    assert.equal(res.fieldsWritten, 1);
    assert.equal(await readFile(envPath, 'utf8'), 'OPENAI_API_KEY=sk-super-secret\n');
    const info = await stat(envPath);
    assert.equal(info.mode & 0o777, 0o600);

    // Raw mode refuses overwrite without overwrite: true
    const rawPath = path.join(dir, 'token.txt');
    await writeFile(rawPath, 'old-token\n');
    const rawInputNoOverwrite = secureWriteToolInputSchema.parse({
      path: 'token.txt',
      mode: 'raw',
      reason: 'Write token',
      fields: [{ id: 'token', label: 'Token' }],
    });
    const rawSem = validateToolInputSemantics(rawInputNoOverwrite);
    assert.equal(rawSem.ok, true);
    if (!rawSem.ok) return;
    await assert.rejects(
      () => prepareWritePreview(rawInputNoOverwrite, rawSem.plan, rawPath, true),
      /overwrite: true/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('redactSecretValues scrubs any accidental secret occurrences from error strings', () => {
  assert.equal(
    redactSecretValues('Write failed near sk-secret-9999 on disk', { k: 'sk-secret-9999' }),
    'Write failed near [REDACTED] on disk',
  );
});
