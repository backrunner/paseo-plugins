import assert from 'node:assert/strict';
import test from 'node:test';
import type { PendingRequest } from '../shared/contracts';
import { SecureWriteClientStore } from './store';

function makeRequest(requestId: string, agentId = 'agent-1'): PendingRequest {
  return {
    requestId,
    agentId,
    workspaceId: 'ws-1',
    agentTitle: 'Agent',
    agentProvider: 'codex',
    cwd: '/tmp/workspace',
    requestedPath: '.env.local',
    resolvedPath: '/tmp/workspace/.env.local',
    displayPath: '.env.local',
    symlinkTarget: null,
    outsideWorkspace: false,
    sensitivePathKind: null,
    gitWarning: null,
    fileExists: false,
    willOverwrite: false,
    newFileMode: '0600',
    mode: 'dotenv',
    reason: 'API key',
    fields: [{ id: 'API_KEY', label: 'API Key' }],
    previewEntries: [{ fieldId: 'API_KEY', key: 'API_KEY', label: 'API Key', action: 'add' }],
    templatePreview: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + 300_000,
  };
}

test('SecureWriteClientStore auto-opens modal once per request and respects dismiss without re-popping', () => {
  const store = new SecureWriteClientStore();
  const req1 = makeRequest('req-1', 'agent-1');

  store.applySnapshot([req1]);
  assert.equal(store.getSnapshot().activeModalRequestId, 'req-1');

  // Dismiss keeps request pending but closes modal and prevents re-popup on subsequent snapshots
  store.dismissModal('req-1');
  assert.equal(store.getSnapshot().activeModalRequestId, null);
  store.applySnapshot([req1]);
  assert.equal(store.getSnapshot().activeModalRequestId, null);

  // Explicit openModal reopens it
  store.openModal('req-1');
  assert.equal(store.getSnapshot().activeModalRequestId, 'req-1');

  // Resolving req-1 closes modal (or advances to next undismissed request)
  const req2 = makeRequest('req-2', 'agent-2');
  store.applySnapshot([req2]);
  assert.equal(store.getSnapshot().activeModalRequestId, 'req-2');

  store.applySnapshot([]);
  assert.equal(store.getSnapshot().activeModalRequestId, null);
});

test('SecureWriteClientStore modal coordinator elects exactly one host by priority', () => {
  const store = new SecureWriteClientStore();
  const req1 = makeRequest('req-1', 'agent-1');
  store.applySnapshot([req1]);

  const sidebarId = store.allocateHostId('sidebar');
  const unregSidebar = store.registerHost('sidebar', undefined, sidebarId);
  assert.equal(store.getSnapshot().winningHostId, sidebarId);

  // A late timeline must not steal the modal and discard the partially entered secret.
  const timelineMatchId = store.allocateHostId('timeline');
  const unregMatch = store.registerHost('timeline', 'agent-1', timelineMatchId);
  assert.equal(store.getSnapshot().winningHostId, sidebarId);
  store.dismissModal();
  store.openModal('req-1');
  assert.equal(store.getSnapshot().winningHostId, timelineMatchId);

  // Non-matching timeline host does NOT beat matching timeline host
  const timelineOtherId = store.allocateHostId('timeline');
  const unregOther = store.registerHost('timeline', 'agent-999', timelineOtherId);
  assert.equal(store.getSnapshot().winningHostId, timelineMatchId);

  // Dedicated screen suppresses Modal entirely
  const unregScreen = store.registerHost('screen');
  assert.equal(store.getSnapshot().winningHostId, null);
  unregScreen();
  assert.equal(store.getSnapshot().winningHostId, timelineMatchId);

  // Unmounting matching timeline falls back cleanly to sidebar
  unregMatch();
  assert.equal(store.getSnapshot().winningHostId, sidebarId);

  unregSidebar();
  // With sidebar gone, remaining timeline host acts as fallback
  assert.equal(store.getSnapshot().winningHostId, timelineOtherId);

  unregOther();
  assert.equal(store.getSnapshot().winningHostId, null);
});
