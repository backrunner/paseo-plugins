import assert from 'node:assert/strict';
import test from 'node:test';
import type { PaseoApi } from '@getpaseo/client';
import {
  listCatalog,
  messageCandidates,
  projectOptions,
  prepareCatalogItem,
  searchCatalog,
} from './catalog';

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

function projectCatalog() {
  const entries = [
    ['remote', 'web', 'Web', 'Fix search ranking', 'frontend', '/web', false],
    ['metadata', 'app', 'Search', 'Cache entries', 'cache', '/repo', false],
    ['self', 'app', 'Search', 'This conversation', 'here', '/repo', false],
    ['archived', 'app', 'Search', 'Search', 'old', '/repo', true],
    ['worktree', 'app', 'Search', 'Search project history', 'branch', '/outside/tree', false],
    ['renamed', 'app', 'Search', 'Update settings', 'renamed', '/repo', false],
    ['other', 'peer', 'Web', 'Display results', 'elsewhere', '/elsewhere', true],
  ].map(([id, key, projectName, workspaceName, workspaceId, cwd, archived]) => ({
    agent: {
      ...makeAgent(String(id), String(workspaceId), String(cwd), !!archived),
      title: 'Original request ' + id,
    },
    project: { projectKey: key, projectName, workspaceName },
  }));
  const filters: { projectKeys?: string[] }[] = [];
  const paseo = {
    workspaces: {
      list: async () => ({
        entries: [
          { id: 'here', projectId: 'app', title: 'This conversation', workspaceDirectory: '/repo' },
          {
            id: 'branch',
            projectId: 'app',
            title: 'Search project history',
            workspaceDirectory: '/outside/tree',
          },
        ],
      }),
    },
    agents: {
      list: async ({ filter }: { filter: { projectKeys?: string[] } }) => {
        filters.push(filter);
        // Simulate an older host which ignores projectKeys.
        return { entries, pageInfo: { hasMore: false } };
      },
      ref: (id: string) => {
        const source = entries.find((e) => e.agent.id === id)!;
        return {
          address: { serverId: 'h1' },
          refresh: async () => source,
          timeline: {
            refetch: async () => ({
              agentId: id,
              agent: source.agent,
              projection: 'projected',
              epoch: 'e',
              entries: [
                {
                  seqStart: 1,
                  seqEnd: 1,
                  timestamp: '2026-12-01',
                  item: { type: 'user_message', text: 'Not for attachments' },
                },
              ],
              window: { maxSeq: 1 },
            }),
          },
        };
      },
    },
  } as unknown as PaseoApi;
  return { paseo, filters };
}

test('Paseo placement titles survive archive, content search, picker and attachment preparation', async () => {
  const { paseo } = projectCatalog();
  const source = { workspaceId: 'here', excludeAgentId: 'self', scope: 'project' as const };
  const listed = await listCatalog(
    paseo,
    { ...source, query: 'original request archived' },
    signal,
  );
  assert.deepEqual(
    listed.items.map((s) => [s.title, s.agentTitle, s.projectName]),
    [['Search', 'Original request archived', 'Search']],
  );
  const messages = await messageCandidates(paseo, source, signal);
  assert.equal(messages.find((s) => s.agentId === 'archived')?.title, 'Search');
  const native = await searchCatalog(paseo, 'Search', signal, source);
  const prepared = await prepareCatalogItem(paseo, 'archived', signal);
  for (const item of [prepared.item, native.items[0]]) {
    assert.equal(item?.title, 'Search');
    assert.ok(item?.text.includes('"title":"Search"'));
    assert.ok(!item?.text.includes('Original request'));
    assert.ok(!item?.text.includes('Not for attachments'));
  }
});

test('specific project scope includes worktrees, distinguishes namesakes and filters both search paths', async () => {
  const { paseo, filters } = projectCatalog();
  const scope = { workspaceId: 'here', excludeAgentId: 'self', scope: 'project' as const };
  const here = await listCatalog(paseo, scope, signal);
  assert.deepEqual(
    here.items.map((s) => s.agentId),
    ['metadata', 'archived', 'worktree', 'renamed'],
  );
  assert.deepEqual(filters[0]?.projectKeys, ['app']);
  const all = await listCatalog(paseo, { ...scope, scope: 'all' }, signal);
  assert.deepEqual(
    all.items.map((s) => s.agentId),
    ['remote', 'metadata', 'archived', 'worktree', 'renamed', 'other'],
  );
  const projects = await projectOptions(
    paseo,
    { excludeAgentId: 'self', includeArchived: true },
    signal,
  );
  assert.deepEqual(
    projects.projects.map((p) => [p.key, p.name, p.count]),
    [
      ['id:web', 'Web', 1],
      ['id:app', 'Search', 4],
      ['id:peer', 'Web', 1],
    ],
  );
  const selected = { ...scope, selectedProject: 'id:peer' };
  assert.deepEqual(
    (await listCatalog(paseo, selected, signal)).items.map((s) => s.agentId),
    ['other'],
  );
  assert.deepEqual(
    (await messageCandidates(paseo, selected, signal)).map((s) => s.agentId),
    ['other'],
  );
  assert.deepEqual(
    await messageCandidates(paseo, { ...selected, includeArchived: false }, signal),
    [],
  );
  assert.deepEqual(filters.at(-1)?.projectKeys, ['peer']);
});

test('exact and prefix titles outrank details across pages, titles only never matches the original request', async () => {
  const { paseo } = projectCatalog();
  const scope = { scope: 'all' as const, query: 'search', limit: 2, excludeAgentId: 'self' };
  const page = await listCatalog(paseo, scope, signal);
  assert.deepEqual(
    page.items.map((s) => s.agentId),
    ['archived', 'worktree'],
  );
  assert.equal(page.nextOffset, 2);
  const next = await listCatalog(paseo, { ...scope, offset: page.nextOffset }, signal);
  assert.deepEqual(
    next.items.map((s) => s.agentId),
    ['remote', 'metadata'],
  );
  const titles = await listCatalog(paseo, { ...scope, titlesOnly: true, limit: 10 }, signal);
  assert.deepEqual(
    titles.items.map((s) => s.agentId),
    ['archived', 'worktree', 'remote'],
  );
  assert.deepEqual(
    (await listCatalog(paseo, { ...scope, query: 'original', titlesOnly: true }, signal)).items,
    [],
  );
});

test('missing placement never assigns a different workspace title in the same directory', async () => {
  const { paseo } = catalog([
    [makeAgent('old', 'old'), makeAgent('anonymous'), makeAgent('visible', 'here')],
  ]);
  const result = await listCatalog(paseo, { scope: 'all' }, signal);
  assert.deepEqual(
    result.items.map((item) => item.title),
    ['Task old', 'Task anonymous', 'Repository'],
  );
  assert.deepEqual(
    (await listCatalog(paseo, { query: 'Repository' }, signal)).items.map((s) => s.agentId),
    ['visible'],
  );
});
