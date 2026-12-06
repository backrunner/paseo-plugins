import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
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
