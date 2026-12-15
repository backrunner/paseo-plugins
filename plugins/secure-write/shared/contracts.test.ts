import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseJsonTargetPath,
  requiresRiskConfirmation,
  secureWriteToolInputSchema,
  validateToolInputSemantics,
} from './contracts';

test('parseJsonTargetPath parses dot paths and RFC 6901 JSON Pointers', () => {
  assert.deepEqual(parseJsonTargetPath('providers.openai.apiKey'), [
    'providers',
    'openai',
    'apiKey',
  ]);
  assert.deepEqual(parseJsonTargetPath('/providers/openai/api~1key~0v1'), [
    'providers',
    'openai',
    'api/key~v1',
  ]);
});

test('parseJsonTargetPath rejects prototype pollution and empty segments', () => {
  assert.throws(() => parseJsonTargetPath('__proto__.polluted'), /Forbidden/);
  assert.throws(() => parseJsonTargetPath('a.constructor.b'), /Forbidden/);
  assert.throws(() => parseJsonTargetPath('a.prototype'), /Forbidden/);
  assert.throws(() => parseJsonTargetPath('a..b'), /Invalid/);
  assert.throws(() => parseJsonTargetPath('/a//b'), /Invalid/);
  assert.throws(() => parseJsonTargetPath('   '), /empty/);
});

test('validateToolInputSemantics validates dotenv, json, template, and raw modes', () => {
  const dotenvOk = validateToolInputSemantics(
    secureWriteToolInputSchema.parse({
      path: '.env.local',
      mode: 'dotenv',
      reason: 'Configure API keys',
      fields: [
        { id: 'OPENAI_API_KEY', label: 'OpenAI Key' },
        { id: 'anthropic', label: 'Anthropic Key', target: 'ANTHROPIC_API_KEY' },
      ],
    }),
  );
  assert.equal(dotenvOk.ok, true);
  if (dotenvOk.ok) {
    assert.deepEqual(dotenvOk.plan.targets, {
      OPENAI_API_KEY: 'OPENAI_API_KEY',
      anthropic: 'ANTHROPIC_API_KEY',
    });
  }

  const dotenvBadKey = validateToolInputSemantics(
    secureWriteToolInputSchema.parse({
      path: '.env',
      mode: 'dotenv',
      reason: 'Bad key',
      fields: [{ id: 'bad-key', label: 'Bad Key' }],
    }),
  );
  assert.equal(dotenvBadKey.ok, false);

  const jsonConflict = validateToolInputSemantics(
    secureWriteToolInputSchema.parse({
      path: 'config.json',
      mode: 'json',
      reason: 'Conflict',
      fields: [
        { id: 'a', label: 'A', target: 'auth' },
        { id: 'b', label: 'B', target: 'auth.token' },
      ],
    }),
  );
  assert.equal(jsonConflict.ok, false);

  const templateMissing = validateToolInputSemantics(
    secureWriteToolInputSchema.parse({
      path: 'config.yaml',
      mode: 'template',
      reason: 'Missing token',
      template: 'token: {{OTHER}}',
      fields: [{ id: 'API_KEY', label: 'API Key' }],
    }),
  );
  assert.equal(templateMissing.ok, false);

  const rawMulti = validateToolInputSemantics(
    secureWriteToolInputSchema.parse({
      path: 'secret.pem',
      mode: 'raw',
      reason: 'Too many fields',
      fields: [
        { id: 'k1', label: 'K1' },
        { id: 'k2', label: 'K2' },
      ],
    }),
  );
  assert.equal(rawMulti.ok, false);

  const nullByte = validateToolInputSemantics(
    secureWriteToolInputSchema.parse({
      path: '.env\0.txt',
      mode: 'raw',
      reason: 'Null byte',
      fields: [{ id: 'k1', label: 'K1' }],
    }),
  );
  assert.equal(nullByte.ok, false);
});

test('requiresRiskConfirmation flags outside-workspace or sensitive paths', () => {
  assert.equal(
    requiresRiskConfirmation({ outsideWorkspace: false, sensitivePathKind: null }),
    false,
  );
  assert.equal(requiresRiskConfirmation({ outsideWorkspace: true, sensitivePathKind: null }), true);
  assert.equal(
    requiresRiskConfirmation({ outsideWorkspace: false, sensitivePathKind: 'git-internal' }),
    true,
  );
});

test('field ids cannot shadow form state and JSON pointer previews retain literal dots', () => {
  const input = (id: string) =>
    secureWriteToolInputSchema.parse({
      mode: 'json',
      path: 'settings.json',
      reason: 'Configuration',
      fields: [{ id, label: 'Key', target: '/service.token' }],
    });
  for (const id of ['__proto__', 'constructor', 'toString']) {
    assert.equal(validateToolInputSemantics(input(id)).ok, false);
  }
  const semantic = validateToolInputSemantics(input('token'));
  assert.ok(semantic.ok);
  assert.equal(semantic.plan.targets.token, '/service.token');
  assert.throws(() => parseJsonTargetPath('/invalid~2path'), /Invalid/);
  for (const path of ['  ', 'a\nb', 'config\u202e.txt']) {
    assert.equal(validateToolInputSemantics({ ...input('key'), path }).ok, false);
  }
});
