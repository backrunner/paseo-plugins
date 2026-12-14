import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { VisualStore } from './store';

test('VisualStore persists and reloads entries across instances and rejects unsafe IDs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-visuals-store-'));
  try {
    const storeA = new VisualStore({ dir });
    await storeA.put({
      visualId: 'vis-123',
      format: 'svg',
      title: 'Diagram',
      content: '<svg viewBox="0 0 10 10"></svg>',
      createdAt: Date.now(),
    });

    const storeB = new VisualStore({ dir });
    const loaded = await storeB.get('vis-123');
    assert.equal(loaded?.visualId, 'vis-123');
    assert.equal(loaded?.format, 'svg');
    assert.equal(loaded?.content, '<svg viewBox="0 0 10 10"></svg>');

    assert.equal(await storeB.get('../etc/passwd'), null);
    await assert.rejects(
      () =>
        storeB.put({
          visualId: '../bad',
          format: 'svg',
          content: '<svg></svg>',
          createdAt: Date.now(),
        }),
      /Invalid visualId/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
