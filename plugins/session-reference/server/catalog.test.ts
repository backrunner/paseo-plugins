import assert from 'node:assert/strict';
import test from 'node:test';
import type { PaseoApi } from '@getpaseo/client';
import { listCatalog, messageCandidates } from './catalog';

const makeAgent = (id: string, workspaceId?: string, cwd = '/repo', archived = false) => ({
  id,
  workspaceId,
  cwd,
  title: 'Task ' + id,
  provider: 'codex',
  model: 'demo',
  archivedAt: archived ? '2026-12-01' : null,
});

function catalog(pages: ReturnType<typeof makeAgent>[][]) {
  const calls: number[] = [];
  const paseo = {
    workspaces: {
      list: async () => ({
        entries: [{ id: 'here', title: 'Repository', workspaceDirectory: '/repo' }],
      }),
    },
    agents: {
      list: async ({ page }: { page: { cursor?: string } }) => {
        const index = Number(page.cursor ?? 0);
        calls.push(index);
        return {
          entries: pages[index]!.map((agent) => ({ agent })),
          pageInfo: { hasMore: index < pages.length - 1, nextCursor: String(index + 1) },
        };
      },
    },
  } as unknown as PaseoApi;
  return { paseo, calls };
}

const signal = new AbortController().signal;

test('workspace and previous directory history outrank a full page of recent unrelated matches', async () => {
  const { paseo, calls } = catalog([
    Array.from({ length: 200 }, (_, i) => makeAgent('recent-' + i, 'other', '/elsewhere')),
    [
      makeAgent('current', 'here'),
      makeAgent('old-workspace', 'old', '/repo/', true),
      makeAgent('nested-checkout', 'checkout', '/repo/worktree'),
      makeAgent('local-archived', 'here', '/repo', true),
      makeAgent('local-new', 'here', '/repo/pkg'),
      makeAgent('local-older', 'here'),
      makeAgent('local-older', 'here'),
      makeAgent('same-path', 'second'),
    ],
  ]);
  const input = { workspaceId: 'here', excludeAgentId: 'current', limit: 6, query: 'task codex' };
  const { items } = await listCatalog(paseo, input, signal);
  assert.deepEqual(calls, [0, 1]);
  assert.deepEqual(
    items.map((item) => [item.agentId, item.workspaceMatch]),
    [
      ['local-new', 'workspace'],
      ['local-older', 'workspace'],
      ['local-archived', 'workspace'],
      ['same-path', 'directory'],
      ['old-workspace', 'directory'],
      ['recent-0', 'other'],
    ],
  );
  const scoped = await listCatalog(
    paseo,
    { ...input, scope: 'workspace', includeArchived: false },
    signal,
  );
  assert.deepEqual(
    scoped.items.map((item) => item.agentId),
    ['local-new', 'local-older', 'same-path'],
  );
});

test('directory matching normalises separators without leaking into siblings or nested worktrees', async () => {
  const { paseo } = catalog([
    [
      makeAgent('similar', undefined, 'C:/work/application'),
      makeAgent('nested', 'worktree', 'C:/work/app/nested'),
      makeAgent('legacy', undefined, 'C:/work/app/lib'),
      makeAgent('earlier', 'old', 'C:/Work/App/', true),
    ],
  ]);
  const input = { cwd: 'c:\\Work\\App\\', scope: 'workspace' as const };
  const { items } = await listCatalog(paseo, input, signal);
  assert.deepEqual(
    items.map((item) => item.agentId),
    ['legacy', 'earlier'],
  );
  assert.deepEqual((await listCatalog(paseo, { ...input, query: '#earlie' }, signal)).items, [
    items[1],
  ]);
});

test('only a full highest priority group with a lookahead ends the scan early', async () => {
  const { paseo, calls } = catalog([
    [makeAgent('here-1', 'here'), makeAgent('here-2', 'here'), makeAgent('here-3', 'here')],
    [makeAgent('old', 'here')],
  ]);
  for (const context of [{}, { workspaceId: 'here' }, { cwd: '/repo' }]) {
    const { items } = await listCatalog(paseo, { ...context, limit: 2 }, signal);
    assert.deepEqual(
      items.map((item) => item.agentId),
      ['here-1', 'here-2'],
    );
  }
  assert.deepEqual(calls, [0, 0, 0]);
});

test('search stays bounded at ten pages when no entry matches', async () => {
  const { paseo, calls } = catalog(
    Array.from({ length: 11 }, (_, i) => [makeAgent(String(i), 'other', '/other')]),
  );
  const { items } = await listCatalog(paseo, { workspaceId: 'here', scope: 'workspace' }, signal);
  assert.deepEqual(items, []);
  assert.equal(calls.length, 10);
});

test('load more crosses group boundaries without losing archived entries or the last page', async () => {
  const { paseo } = catalog([
    [
      makeAgent('away', 'other', '/elsewhere'),
      makeAgent('old', 'here', '/repo', true),
      makeAgent('first', 'here'),
      makeAgent('second', 'other'),
    ],
  ]);
  const input = { workspaceId: 'here', limit: 2 };
  const first = await listCatalog(paseo, input, signal);
  assert.deepEqual(
    first.items.map((x) => x.agentId),
    ['first', 'old'],
  );
  assert.equal(first.nextOffset, 2);
  const last = await listCatalog(paseo, { ...input, offset: first.nextOffset }, signal);
  assert.deepEqual(
    last.items.map((x) => x.agentId),
    ['second', 'away'],
  );
  assert.equal(last.nextOffset, undefined);
});

test('message search applies scope, visibility, self and archive filters before reading history', async () => {
  const { paseo } = catalog([
    [
      makeAgent('self', 'here'),
      { ...makeAgent('internal', 'here'), ...{ internal: true } },
      { ...makeAgent('helper', 'here'), ...{ background: true } },
      makeAgent('archived', 'here', '/repo', true),
      makeAgent('other', 'away', '/away'),
      makeAgent('same', 'reopened', '/repo'),
      makeAgent('current', 'here'),
    ],
  ]);
  const scoped = await messageCandidates(
    paseo,
    {
      workspaceId: 'here',
      excludeAgentId: 'self',
      includeArchived: false,
      scope: 'workspace',
    },
    signal,
  );
  assert.deepEqual(
    scoped.map((item) => item.agentId),
    ['current', 'same'],
  );
});
