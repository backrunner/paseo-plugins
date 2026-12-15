import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { PluginHookAgent } from '@getpaseo/plugin/server';
import {
  DEFAULT_CONFIG,
  secureWriteToolInputSchema,
  type PendingRequest,
  type SecureWriteConfig,
  type TimelineItemData,
} from '../shared/contracts';
import { SecureWriteBroker } from './store';

function makeAgent(cwd: string): PluginHookAgent {
  return {
    id: 'agent-1',
    workspaceId: 'ws-1',
    provider: 'codex',
    cwd,
    title: 'Test Agent',
    background: false,
    parentAgentId: null,
    metadata: {},
  };
}

test('SecureWriteBroker bypasses agent completely and never leaks secret values', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'secure-write-broker-'));
  try {
    const timelineEvents: TimelineItemData[] = [];
    const notifications: PendingRequest[] = [];
    const snapshots: PendingRequest[][] = [];

    const broker = new SecureWriteBroker({
      getConfig: () => DEFAULT_CONFIG,
      homedir: dir,
      skipGitCheck: true,
      onTimelineUpdate: (_agentId, data) => {
        timelineEvents.push(data);
      },
      onNotify: (req) => {
        notifications.push(req);
      },
    });

    const unsub = broker.subscribe((list) => snapshots.push(list));
    const ac = new AbortController();
    const secretValue = 'sk-ultra-secret-value-XYZ-98765';

    const toolPromise = broker.requestWrite(
      secureWriteToolInputSchema.parse({
        path: '.env.local',
        mode: 'dotenv',
        reason: 'Configure OpenAI API key',
        fields: [{ id: 'OPENAI_API_KEY', label: 'OpenAI API Key' }],
      }),
      { agent: makeAgent(dir), signal: ac.signal },
    );

    // Wait a tick for async inspection to enqueue request.
    await new Promise((r) => setTimeout(r, 30));

    const pending = broker.listPending();
    assert.equal(pending.length, 1);
    assert.equal(notifications.length, 1);
    assert.equal(timelineEvents.length, 1);
    assert.equal(timelineEvents[0].status, 'pending');

    // Missing required field fails validation and keeps request pending.
    const badSubmit = await broker.submit({
      requestId: pending[0].requestId,
      values: { OPENAI_API_KEY: '' },
    });
    assert.equal(badSubmit.status, 'validation_error');
    assert.equal(broker.listPending().length, 1);

    // Valid submit writes file and resolves tool with ZERO secret leakage.
    const okSubmit = await broker.submit({
      requestId: pending[0].requestId,
      values: { OPENAI_API_KEY: secretValue },
    });
    assert.equal(okSubmit.status, 'written');
    assert.equal(broker.listPending().length, 0);

    const toolResult = await toolPromise;
    assert.equal(toolResult.isError, undefined);
    const serializedToolResult = JSON.stringify(toolResult);
    assert.equal(
      serializedToolResult.includes(secretValue),
      false,
      'Tool result must never contain secret',
    );
    assert.equal(
      JSON.stringify(timelineEvents).includes(secretValue),
      false,
      'Timeline events must never contain secret',
    );
    assert.equal(
      JSON.stringify(notifications).includes(secretValue),
      false,
      'Notifications must never contain secret',
    );
    assert.equal(
      JSON.stringify(snapshots).includes(secretValue),
      false,
      'Subscription snapshots must never contain secret',
    );
    assert.equal(timelineEvents[1].status, 'written');

    const diskContent = await readFile(path.join(dir, '.env.local'), 'utf8');
    assert.equal(diskContent, `OPENAI_API_KEY=${secretValue}\n`);

    unsub();
    broker.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('SecureWriteBroker enforces workspace-only policy and outside-workspace confirmation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'secure-write-policy-'));
  try {
    const workspace = path.join(root, 'workspace');
    const outside = path.join(root, 'outside');
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });

    let config: SecureWriteConfig = { ...DEFAULT_CONFIG, pathPolicy: 'workspace-only' };
    const broker = new SecureWriteBroker({
      getConfig: () => config,
      homedir: root,
      skipGitCheck: true,
    });

    const ac = new AbortController();
    const blocked = await broker.requestWrite(
      secureWriteToolInputSchema.parse({
        path: '../outside/secret.env',
        mode: 'dotenv',
        reason: 'Write outside',
        fields: [{ id: 'TOKEN', label: 'Token' }],
      }),
      { agent: makeAgent(workspace), signal: ac.signal },
    );
    assert.equal(blocked.isError, true);
    assert.match(blocked.text ?? '', /workspace-only|disabled/i);
    assert.equal(broker.listPending().length, 0);

    // Now allow with warning: must require explicit confirmRisk === true
    config = { ...DEFAULT_CONFIG, pathPolicy: 'warn-outside' };
    const pendingPromise = broker.requestWrite(
      secureWriteToolInputSchema.parse({
        path: '../outside/secret.env',
        mode: 'dotenv',
        reason: 'Write outside with confirmation',
        fields: [{ id: 'TOKEN', label: 'Token' }],
      }),
      { agent: makeAgent(workspace), signal: ac.signal },
    );

    await new Promise((r) => setTimeout(r, 30));
    const [req] = broker.listPending();
    assert.ok(req);
    assert.equal(req.outsideWorkspace, true);

    const noConfirm = await broker.submit({
      requestId: req.requestId,
      values: { TOKEN: 'my-secret-token' },
      confirmRisk: false,
    });
    assert.equal(noConfirm.status, 'validation_error');

    const withConfirm = await broker.submit({
      requestId: req.requestId,
      values: { TOKEN: 'my-secret-token' },
      confirmRisk: true,
    });
    assert.equal(withConfirm.status, 'written');
    await pendingPromise;
    assert.equal(
      await readFile(path.join(outside, 'secret.env'), 'utf8'),
      'TOKEN=my-secret-token\n',
    );

    broker.dispose();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('SecureWriteBroker handles decline, abort signal, and double-submit safely', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'secure-write-cancel-'));
  try {
    const broker = new SecureWriteBroker({
      getConfig: () => DEFAULT_CONFIG,
      homedir: dir,
      skipGitCheck: true,
    });

    // 1. User declines
    const ac1 = new AbortController();
    const p1 = broker.requestWrite(
      secureWriteToolInputSchema.parse({
        path: '.env',
        mode: 'dotenv',
        reason: 'Decline test',
        fields: [{ id: 'A', label: 'A' }],
      }),
      { agent: makeAgent(dir), signal: ac1.signal },
    );
    await new Promise((r) => setTimeout(r, 20));
    const [req1] = broker.listPending();
    const rej = broker.reject(req1.requestId);
    assert.deepEqual(rej, { ok: true, status: 'cancelled' });
    const res1 = await p1;
    assert.equal(res1.isError, false);
    assert.match(res1.text ?? '', /declined/i);

    // 2. Abort signal cancels pending request
    const ac2 = new AbortController();
    const p2 = broker.requestWrite(
      secureWriteToolInputSchema.parse({
        path: '.env',
        mode: 'dotenv',
        reason: 'Abort test',
        fields: [{ id: 'B', label: 'B' }],
      }),
      { agent: makeAgent(dir), signal: ac2.signal },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(broker.listPending().length, 1);
    ac2.abort();
    const res2 = await p2;
    assert.equal(res2.isError, true);
    assert.equal(broker.listPending().length, 0);

    broker.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'secure-write-submit-'));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const config = { ...DEFAULT_CONFIG };
  const events: TimelineItemData[] = [];
  let now = Date.now();
  const broker = new SecureWriteBroker({
    getConfig: () => config,
    now: () => now,
    homedir: root,
    skipGitCheck: true,
    onTimelineUpdate: (_, event) => {
      events.push(event);
    },
  });
  t.after(async () => {
    broker.dispose();
    await rm(root, { recursive: true, force: true });
  });
  async function prompt(path = 'token', createDirectories = true) {
    const ac = new AbortController();
    const existing = new Set(broker.listPending().map((r) => r.requestId));
    const pending = new Promise<PendingRequest>((resolve) => {
      const unsubscribe = broker.subscribe((list) => {
        const req = list.find((r) => !existing.has(r.requestId));
        if (req) {
          unsubscribe();
          resolve(req);
        }
      });
    });
    const result = broker.requestWrite(
      {
        mode: 'raw',
        path,
        overwrite: true,
        reason: 'QA',
        createDirectories,
        fields: [{ id: 'token', label: 'Token', required: false }],
      },
      { agent: makeAgent(workspace), signal: ac.signal },
    );
    const request = await Promise.race([
      pending,
      result.then(() => {
        throw new Error('Prompt not created');
      }),
    ]);
    const submit = (token = 'abc') =>
      broker.submit({ requestId: request.requestId, values: { token }, confirmRisk: true });
    return { result, request, submit, ac };
  }
  return {
    broker,
    config,
    events,
    prompt,
    root,
    workspace,
    expire: () => {
      now += 600_000;
    },
  };
}

test('a changed file, new file, or redirected parent invalidates approval', async (t) => {
  const { prompt, root, workspace, events } = await fixture(t);
  const target = path.join(workspace, 'token');
  const created = await prompt();
  await writeFile(target, 'existing');
  const response = await created.submit();
  assert.equal(response.status, 'error');
  assert.ok(response.status === 'error' && response.code === 'target_changed');
  assert.equal((await created.result).isError, true);
  assert.equal(await readFile(target, 'utf8'), 'existing');

  const updated = await prompt();
  await writeFile(target, 'newer edit');
  assert.equal((await updated.submit()).status, 'error');
  assert.equal(await readFile(target, 'utf8'), 'newer edit');

  const moved = await prompt('folder/secret');
  await symlink(root, path.join(workspace, 'folder'), 'dir');
  assert.equal((await moved.submit()).status, 'error');
  assert.equal((await moved.result).isError, true);
  assert.deepEqual(await readdir(root), ['workspace']);
  assert.deepEqual(
    events.map((e) => e.status),
    ['pending', 'aborted', 'pending', 'aborted', 'pending', 'aborted'],
  );
});

test('policy is enforced again at submission and an empty optional raw value cannot truncate a file', async (t) => {
  const { prompt, config, root } = await fixture(t);
  await writeFile(path.join(root, 'token'), 'keep');
  const pending = await prompt('../token');
  assert.equal((await pending.submit('')).status, 'validation_error');
  config.pathPolicy = 'workspace-only';
  assert.equal((await pending.submit()).status, 'error');
  assert.equal((await pending.result).isError, true);
  assert.equal(await readFile(path.join(root, 'token'), 'utf8'), 'keep');
});

test('abort, expiry and shutdown during submission cannot publish a file or emit written', async (t) => {
  for (const reason of ['abort', 'expire', 'dispose']) {
    const { prompt, broker, expire, events, workspace } = await fixture(t);
    const pending = await prompt();
    const submitting = pending.submit();
    if (reason === 'abort') pending.ac.abort();
    if (reason === 'expire') expire();
    if (reason === 'dispose') broker.dispose();
    assert.equal((await submitting).status, 'not_found');
    assert.equal((await pending.result).isError, true);
    assert.deepEqual(await readdir(workspace), []);
    assert.deepEqual(
      events.map((e) => e.status),
      ['pending', reason === 'expire' ? 'expired' : 'aborted'],
    );
  }
});

test('concurrent writes and declines return busy without a second completion', async (t) => {
  const { broker, prompt } = await fixture(t);
  const a = await prompt();
  const b = await prompt();
  const submitting = a.submit();
  assert.deepEqual(broker.reject(a.request.requestId), { ok: false, status: 'busy' });
  for (const duplicate of [a.submit(), b.submit()]) {
    const response = await duplicate;
    assert.ok(response.status === 'error' && response.code === 'busy');
  }
  assert.equal((await submitting).status, 'written');
  assert.equal((await a.submit()).status, 'not_found');
  assert.equal((await b.submit()).status, 'error');
});

test('write failures use a fixed, retryable message without including input or system errors', async (t) => {
  const { prompt, workspace } = await fixture(t);
  const pending = await prompt('missing/target', false);
  const response = await pending.submit('abc');
  assert.deepEqual(response, {
    status: 'error',
    code: 'write_failed',
    error: 'Could not write the target file.',
  });
  await mkdir(path.join(workspace, 'missing'));
  assert.equal((await pending.submit()).status, 'written');
});
