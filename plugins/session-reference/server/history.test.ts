import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  PaseoApi,
  PaseoAgentHandle,
  PaseoAgent,
  PaseoAgentListResult,
} from '@getpaseo/client';
import {
  History,
  type Entry,
  type Page,
  digest,
  encodeReference,
  decodeReference,
  previewAgentHistory,
} from './history';
import { listCatalog, prepareCatalogItem, searchCatalog, messageCandidates } from './catalog';
import { scanMessages } from './messages';
import { messageSearch, readInput, searchInput } from '../shared/contracts';

function entry(
  seq: number,
  text = `message ${seq}`,
  type: 'user_message' | 'assistant_message' | 'reasoning' = 'assistant_message',
): Entry {
  return {
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
    provider: 'codex',
    timestamp: '2026-11-15T00:00:00Z',
    item: { type, text },
  };
}
function fixture(count = 20) {
  const entries = Array.from({ length: count }, (_, i) =>
    entry(i + 1, `message ${i + 1}`, i === 0 ? 'user_message' : 'assistant_message'),
  );
  const calls: Parameters<PaseoAgentHandle['timeline']['refetch']>[0][] = [];
  const agent = {
    id: 'source',
    title: 'Fix login',
    cwd: '/project',
    provider: 'codex',
    status: 'idle',
    internal: false,
  } as PaseoAgent;
  const state = {
    epoch: 'epoch',
    gap: false,
    staleCursor: false,
    error: null as string | null,
    wrongAgent: false,
    noProgress: false,
  };
  const handle = {
    address: { agentId: agent.id, serverId: 'host' },
    timeline: {
      refetch: async (options: Parameters<PaseoAgentHandle['timeline']['refetch']>[0] = {}) => {
        calls.push(options);
        const all =
          options.direction === 'before'
            ? entries.filter((e) => e.seqStart < options.cursor!.seq)
            : options.direction === 'after'
              ? entries.filter((e) => e.seqEnd > options.cursor!.seq)
              : entries;
        const selected =
          options.direction === 'after'
            ? all.slice(0, options.limit)
            : all.slice(-(options.limit ?? 50));
        return {
          agentId: state.wrongAgent ? 'other' : agent.id,
          agent,
          entries: state.noProgress && options.limit !== 1 ? [] : selected,
          projection: 'projected',
          epoch: state.epoch,
          reset: false,
          gap: state.gap,
          staleCursor: state.staleCursor,
          error: state.error,
          hasOlder: state.noProgress || (selected.length > 0 && selected[0]!.seqEnd > 1),
          hasNewer: false,
          startCursor: null,
          endCursor: null,
          window: {
            minSeq: 1,
            maxSeq: entries.at(-1)?.seqEnd ?? 0,
            nextSeq: (entries.at(-1)?.seqEnd ?? 0) + 1,
          },
          direction: options.direction ?? 'tail',
          requestId: 'test',
        } satisfies Page;
      },
    },
  };
  const paseo = {
    agents: {
      ref: () => handle as PaseoAgentHandle,
      list: async () =>
        ({
          entries: [{ agent }],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          requestId: 'test',
        }) as PaseoAgentListResult,
    },
  } as unknown as PaseoApi;
  const token = () =>
    encodeReference({
      v: 1,
      host: 'host',
      agent: agent.id,
      epoch: 'epoch',
      seq: entries.at(-1)!.seqEnd,
      anchor: entries.at(-1)!.seqStart,
      hash: digest(entries.at(-1)!),
    });
  const controller = new AbortController();
  return {
    entries,
    calls,
    state,
    agent,
    paseo,
    token,
    controller,
    history: new History(paseo, controller.signal),
  };
}
test('overview identifies excerpts and includes initial request without copying the transcript', async () => {
  const f = fixture(80);
  const output = await f.history.read(readInput.parse({ reference: f.token() }));
  assert.ok('initialRequest' in output);
  assert.equal(output.initialRequest?.[0]?.seq, 1);
  assert.deepEqual(
    output.entries.map((e) => e.seq),
    [73, 74, 75, 76, 77, 78, 79, 80],
  );
  assert.equal(output.nextBeforeSeq, 73);
  assert.match(output.note!, /not a complete handoff summary/);
});
test('older pages cover every message exactly once', async () => {
  const f = fixture(120);
  let beforeSeq: number | undefined;
  const found: number[] = [];
  for (let i = 0; i < 30; i++) {
    const output = await f.history.read(
      readInput.parse({ reference: f.token(), view: 'page', beforeSeq }),
    );
    found.push(...output.entries.map((e) => e.seq));
    if (output.nextBeforeSeq === null) break;
    beforeSeq = output.nextBeforeSeq;
  }
  assert.deepEqual(
    found.sort((a, b) => a - b),
    Array.from({ length: 120 }, (_, i) => i + 1),
  );
});
test('a saved reference excludes subsequently appended messages', async () => {
  const f = fixture();
  const reference = f.token();
  f.entries.push(entry(21, 'NEW REQUIREMENT'));
  const output = await f.history.read(readInput.parse({ reference }));
  assert.equal(output.source.cutoffSeq, 20);
  assert.equal(JSON.stringify(output).includes('NEW REQUIREMENT'), false);
  await assert.rejects(
    f.history.read(readInput.parse({ reference, view: 'entry', entrySeq: 21 })),
    /within/,
  );
  await assert.rejects(
    f.history.search(searchInput.parse({ reference, query: 'x', beforeSeq: 22 })),
    /cutoff/,
  );
});
test('long entries can be reconstructed without losing characters', async () => {
  const f = fixture(1);
  const text = 'a'.repeat(5999) + '😸' + '后续'.repeat(8000);
  f.entries[0] = entry(1, text, 'user_message');
  let offset = 0;
  let result = '';
  do {
    const output = await f.history.read(
      readInput.parse({ reference: f.token(), view: 'entry', entrySeq: 1, offset }),
    );
    const part = output.entries[0]!;
    assert.ok(part.text.length <= 6000);
    result += part.text;
    if (part.nextOffset === null) break;
    assert.ok(part.nextOffset > offset);
    offset = part.nextOffset;
  } while (true);
  assert.equal(result, text);
});
test('large recent messages stay bounded and expose continuation offsets', async () => {
  const f = fixture();
  for (const e of f.entries) e.item = { type: 'assistant_message', text: 'a'.repeat(20000) };
  const output = await f.history.read(readInput.parse({ reference: f.token(), view: 'page' }));
  assert.ok(output.entries.reduce((n, e) => n + e.text.length, 0) <= 6000);
  assert.ok(output.entries.every((e) => e.nextOffset !== null));
});
for (const change of ['epoch', 'gap', 'stale', 'anchor', 'error', 'agent'] as const) {
  test(`rejects invalid history: ${change}`, async () => {
    const f = fixture();
    const reference = f.token();
    if (change === 'epoch') f.state.epoch = 'replaced';
    if (change === 'gap') f.state.gap = true;
    if (change === 'stale') f.state.staleCursor = true;
    if (change === 'anchor')
      f.entries.at(-1)!.item = { type: 'assistant_message', text: 'mutated' };
    if (change === 'error') f.state.error = 'missing';
    if (change === 'agent') f.state.wrongAgent = true;
    await assert.rejects(f.history.read(readInput.parse({ reference })), /Reattach/);
  });
}
test('rejects another host before fetching history', async () => {
  const f = fixture();
  const reference = encodeReference({ ...decodeReference(f.token()), host: 'other' });
  await assert.rejects(f.history.read(readInput.parse({ reference })), /different Paseo host/);
  assert.equal(f.calls.length, 0);
});
test('excludes reasoning and defaults to excluding tool results', async () => {
  const f = fixture(3);
  f.entries[1] = entry(2, 'private thought', 'reasoning');
  f.entries[2]!.item = {
    type: 'tool_call',
    name: 'shell',
    callId: 'tool',
    status: 'completed',
    error: null,
    detail: { type: 'plain_text', text: 'test passed' },
  };
  const input = { reference: f.token(), query: 'test passed' };
  assert.equal((await f.history.search(searchInput.parse(input))).matches.length, 0);
  assert.equal(
    (await f.history.search(searchInput.parse({ ...input, includeTools: true }))).matches.length,
    1,
  );
  await assert.rejects(
    f.history.read(
      readInput.parse({ reference: f.token(), view: 'entry', entrySeq: 2, includeTools: true }),
    ),
    /excluded/,
  );
});
test('search is literal, case insensitive, and locates matches beyond message prefixes', async () => {
  const f = fixture(2);
  f.entries[0] = entry(1, 'x'.repeat(12000) + 'HELLO [world].*', 'user_message');
  const output = await f.history.search(
    searchInput.parse({ reference: f.token(), query: 'hello [world].*' }),
  );
  assert.equal(output.matches.length, 1);
  assert.ok(output.matches[0]!.offset > 11000);
  assert.match(output.matches[0]!.text, /HELLO/);
});
test('search stops after 300 events and continues until a distant result is found', async () => {
  const f = fixture(650);
  f.entries[0] = entry(1, 'ancient decision', 'user_message');
  const first = await f.history.search(
    searchInput.parse({ reference: f.token(), query: 'ancient' }),
  );
  assert.equal(first.scanned, 300);
  assert.equal(first.matches.length, 0);
  assert.equal(first.complete, false);
  const second = await f.history.search(
    searchInput.parse({ reference: f.token(), query: 'ancient', beforeSeq: first.nextBeforeSeq }),
  );
  const last = await f.history.search(
    searchInput.parse({ reference: f.token(), query: 'ancient', beforeSeq: second.nextBeforeSeq }),
  );
  assert.equal(last.complete, true);
  assert.equal(last.matches[0]!.seq, 1);
});
test('ten-match search limit does not skip unprocessed entries', async () => {
  const f = fixture(25);
  const found: number[] = [];
  let beforeSeq: number | undefined;
  for (let i = 0; i < 4; i++) {
    const output = await f.history.search(
      searchInput.parse({ reference: f.token(), query: 'message', beforeSeq }),
    );
    found.push(...output.matches.map((m) => m.seq));
    if (output.nextBeforeSeq === null) break;
    beforeSeq = output.nextBeforeSeq;
  }
  assert.deepEqual(
    found,
    Array.from({ length: 25 }, (_, i) => 25 - i),
  );
});
test('excluded-only pages still return a usable continuation', async () => {
  const f = fixture(200);
  for (let i = 1; i < 200; i++) f.entries[i] = entry(i + 1, 'thought', 'reasoning');
  const output = await f.history.read(readInput.parse({ reference: f.token(), view: 'page' }));
  assert.equal(output.entries.length, 0);
  assert.equal(output.nextBeforeSeq, 51);
});
test('pagination with no progress fails rather than loops', async () => {
  const f = fixture();
  f.state.noProgress = true;
  await assert.rejects(
    f.history.search(searchInput.parse({ reference: f.token(), query: 'hello' })),
    /no progress/,
  );
});
test('cancellation prevents new fetches', async () => {
  const f = fixture();
  f.controller.abort();
  await assert.rejects(f.history.read(readInput.parse({ reference: f.token() })), /abort/i);
  assert.equal(f.calls.length, 0);
});
test('malformed reference and oversized inputs are rejected', () => {
  assert.throws(() => decodeReference('garbage'));
  assert.throws(() => decodeReference('a'.repeat(5000)));
  assert.equal(readInput.safeParse({ reference: 'x', beforeSeq: -1 }).success, false);
  assert.equal(searchInput.safeParse({ reference: 'x', query: ' ' }).success, false);
});
test('native attachment contains a short reference and no transcript', async () => {
  const f = fixture(1);
  f.entries[0] = entry(1, 'SENSITIVE SOURCE CONTENT', 'user_message');
  const output = await searchCatalog(f.paseo, 'login /project', f.controller.signal);
  assert.equal(output.items.length, 1);
  const item = output.items[0]!;
  assert.match(item.url, /^paseo:\/\/h\/host\/agent\/source$/);
  assert.equal(item.text.includes('SENSITIVE SOURCE CONTENT'), false);
  const reference = item.text.match(/Reference: (\S+)/)![1]!;
  assert.equal(
    (await f.history.read(readInput.parse({ reference }))).entries[0]!.text,
    'SENSITIVE SOURCE CONTENT',
  );
  assert.equal(
    (await searchCatalog(f.paseo, 'does not exist', f.controller.signal)).items.length,
    0,
  );
});
test('empty history is omitted and unreadable history is reported', async () => {
  const f = fixture(0);
  assert.deepEqual(await searchCatalog(f.paseo, '', f.controller.signal), { items: [] });
  f.state.error = 'unavailable';
  assert.deepEqual(await searchCatalog(f.paseo, '', f.controller.signal), {
    items: [],
    error: 'history-unavailable',
  });
});

test('merged projected replies page by start sequence and remain individually readable', async () => {
  const f = fixture(12);
  for (let i = 0; i < f.entries.length; i++) {
    const e = f.entries[i]!;
    e.seqStart = i * 10 + 1;
    e.seqEnd = i * 10 + 10;
    e.sourceSeqRanges = [{ startSeq: e.seqStart, endSeq: e.seqEnd }];
    e.collapsed = ['assistant_merge'];
  }
  const reference = f.token();
  const first = await f.history.read(readInput.parse({ reference, view: 'page' }));
  assert.equal(first.nextBeforeSeq, 41);
  const older = await f.history.read(
    readInput.parse({ reference, view: 'page', beforeSeq: first.nextBeforeSeq }),
  );
  assert.deepEqual(
    older.entries.map((e) => e.seq),
    [1, 11, 21, 31],
  );
  assert.equal(older.nextBeforeSeq, null);
  const detail = await f.history.read(readInput.parse({ reference, view: 'entry', entrySeq: 91 }));
  assert.equal(detail.entries[0]!.text, 'message 10');
  const found = await f.history.search(searchInput.parse({ reference, query: 'message 10' }));
  assert.equal(found.matches[0]!.seq, 91);
});

test('an in-progress reply merged across the cutoff invalidates its reference', async () => {
  const f = fixture();
  const reference = f.token();
  f.entries.at(-1)!.seqEnd = 21;
  await assert.rejects(f.history.read(readInput.parse({ reference })), /Reattach/);
});

test('an older tool updated past the cutoff cannot leak future data', async () => {
  const f = fixture(3);
  const reference = f.token();
  f.entries[0]!.seqEnd = 4;
  f.entries[0]!.item = {
    type: 'tool_call',
    name: 'shell',
    callId: 'tool',
    status: 'completed',
    error: null,
    detail: { type: 'plain_text', text: 'FUTURE RESULT' },
  };
  await assert.rejects(
    f.history.read(readInput.parse({ reference, includeTools: true })),
    /Reattach/,
  );
});

test('formats Paseo 0.19 provider_switch items and user_message images cleanly', async () => {
  const f = fixture(3);
  f.entries[0]!.item = {
    type: 'user_message',
    text: '',
    images: [
      { id: 'img1', fileName: 'mockup.png', mimeType: 'image/png', size: 100, path: '/tmp/a.png' },
    ],
  };
  f.entries[1]!.item = {
    type: 'provider_switch',
    fromProvider: 'claude',
    toProvider: 'codex',
    fromModel: 'claude-opus-4-6',
    toModel: 'gpt-5.4',
    context: { includedItems: 1, truncated: false, charCount: 40, budgetChars: 10000 },
  };
  f.entries[2]!.item = { type: 'assistant_message', text: 'Continuing with Codex' };

  const output = await f.history.read(readInput.parse({ reference: f.token() }));
  assert.equal(output.entries.length, 3);
  assert.match(output.entries[0]!.text, /1 attached image: mockup\.png/);
  assert.match(
    output.entries[1]!.text,
    /Switched provider: claude \(claude-opus-4-6\) -> codex \(gpt-5\.4\)/,
  );
  const found = await f.history.search(
    searchInput.parse({ reference: f.token(), query: 'gpt-5.4' }),
  );
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0]!.seq, 2);
});

test('listCatalog excludes background helpers, ranks workspace & active first, and matches workspace name', async () => {
  const agents = [
    {
      id: 'bg-helper',
      title: 'Background helper',
      cwd: '/repo/app',
      provider: 'codex',
      model: 'gpt-5.4',
      status: 'idle',
      internal: false,
      background: true,
      updatedAt: '2026-12-06T12:00:00Z',
    },
    {
      id: 'archived-here',
      title: 'Old work',
      cwd: '/repo/app',
      workspaceId: 'ws-here',
      provider: 'claude',
      model: 'opus',
      status: 'closed',
      archivedAt: '2026-12-05T00:00:00Z',
      updatedAt: '2026-12-06T11:00:00Z',
    },
    {
      id: 'active-other',
      title: 'Other project task',
      cwd: '/repo/other',
      workspaceId: 'ws-other',
      provider: 'codex',
      model: 'gpt-5.4',
      status: 'idle',
      updatedAt: '2026-12-06T10:00:00Z',
    },
    {
      id: 'active-here',
      title: 'Current project task',
      cwd: '/repo/app',
      workspaceId: 'ws-here',
      provider: 'claude',
      model: 'sonnet',
      status: 'running',
      updatedAt: '2026-12-06T09:00:00Z',
    },
  ] as unknown as PaseoAgent[];

  const paseo = {
    agents: {
      list: async ({ filter }: { filter?: { includeArchived?: boolean } } = {}) =>
        ({
          entries: agents
            .filter((a) => (filter?.includeArchived ? true : !a.archivedAt))
            .map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          requestId: 'test',
        }) as PaseoAgentListResult,
    },
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: 'ws-here',
            name: 'paseo-plugins',
            title: 'Paseo Plugins',
            projectDisplayName: 'paseo-plugins',
            projectRootPath: '/repo/app',
            workspaceDirectory: '/repo/app',
          },
        ],
      }),
    },
  } as unknown as PaseoApi;

  const controller = new AbortController();
  const ranked = await listCatalog(
    paseo,
    { workspaceId: 'ws-here', cwd: '/repo/app', includeArchived: true },
    controller.signal,
  );
  assert.deepEqual(
    ranked.items.map((i) => i.agentId),
    ['active-here', 'archived-here', 'active-other'],
  );
  assert.equal(ranked.items[0]!.workspaceName, 'Paseo Plugins');

  const scoped = await listCatalog(
    paseo,
    { workspaceId: 'ws-here', scope: 'workspace', includeArchived: false },
    controller.signal,
  );
  assert.deepEqual(
    scoped.items.map((i) => i.agentId),
    ['active-here'],
  );

  const byWorkspaceName = await listCatalog(
    paseo,
    { query: 'Paseo Plugins sonnet', includeArchived: true },
    controller.signal,
  );
  assert.deepEqual(
    byWorkspaceName.items.map((i) => i.agentId),
    ['active-here'],
  );
});

test('prepareCatalogItem and previewAgentHistory capture fresh cutoffs and bounded excerpts', async () => {
  const f = fixture(6);
  f.entries[0] = entry(1, 'Initial user request about 3D models', 'user_message');
  f.entries[5] = entry(6, 'Latest assistant reply with details', 'assistant_message');

  const prepared = await prepareCatalogItem(f.paseo, 'source', f.controller.signal);
  assert.equal(prepared.error, undefined);
  assert.ok(prepared.item);
  assert.match(prepared.item!.text, /Reference: [A-Za-z0-9_-]+/);

  const preview = await previewAgentHistory(f.paseo, 'source', f.controller.signal);
  assert.equal(preview.error, undefined);
  assert.equal(preview.initial?.seq, 1);
  assert.match(preview.initial!.text, /Initial user request/);
  assert.equal(preview.recent.length, 2);
  assert.equal(preview.recent.at(-1)!.seq, 6);
  assert.equal(preview.hasMoreHistory, true);

  const emptyFix = fixture(0);
  const emptyPrepared = await prepareCatalogItem(
    emptyFix.paseo,
    'source',
    emptyFix.controller.signal,
  );
  assert.equal(emptyPrepared.error, 'empty-history');
  const emptyPreview = await previewAgentHistory(
    emptyFix.paseo,
    'source',
    emptyFix.controller.signal,
  );
  assert.equal(emptyPreview.error, 'empty-history');
});

test('recent prompts cross long turns, ignore blank prompts, and keep the newest three in order', async () => {
  const f = fixture(332);
  f.entries[4] = entry(5, 'earlier', 'user_message');
  f.entries[95] = entry(96, 'first of three', 'user_message');
  f.entries[121] = entry(122, 'second', 'user_message');
  f.entries[170] = entry(171, 'x'.repeat(599) + '😀end', 'user_message');
  f.entries[317] = entry(318, '   ', 'user_message');
  f.entries[329] = entry(330, 'private', 'reasoning');
  const preview = await previewAgentHistory(f.paseo, 'source', f.controller.signal);
  assert.deepEqual(
    preview.prompts.map((p) => p.seq),
    [171, 122, 96],
  );
  assert.equal(preview.prompts[0]?.text.length, 599);
  assert.ok(preview.prompts[0]?.truncated);
  assert.equal(preview.initial?.seq, 1);
  assert.deepEqual(
    preview.recent.map((e) => e.seq),
    [331, 332],
  );
  assert.deepEqual(
    f.calls.map((c) => c?.direction),
    ['tail', 'before', 'before', 'after'],
  );
  assert.ok(!JSON.stringify(preview).includes('private'));
});

test('preview bounds reads even when a turn has hundreds of non-message events', async () => {
  const f = fixture(1000);
  const preview = await previewAgentHistory(f.paseo, 'source', f.controller.signal);
  assert.deepEqual(preview.prompts, []);
  assert.equal(preview.initial?.seq, 1);
  assert.equal(f.calls.length, 6);
});

test('message hits are case-insensitive, literal, bounded and kept out of attachments', async () => {
  const f = fixture(17);
  f.entries[4] = entry(
    5,
    'X'.repeat(800) + 'Search.* 中文 secret ' + 'z'.repeat(500),
    'user_message',
  );
  f.entries[15] = entry(16, 'search.* 中文 private reasoning', 'reasoning');
  f.entries[16]!.item = { type: 'error', message: 'search.* 中文 private error' };
  const input = { query: '中文 SEARCH.*', recentMessages: true };
  const listed = await listCatalog(f.paseo, input, f.controller.signal);
  const match = listed.items[0]?.match;
  assert.equal(match?.seq, 5);
  assert.equal(match.type, 'user_message');
  assert.match(match.text, /Search\.\* 中文 secret/);
  assert.ok(match.text.length < 150 && match.truncated);
  const native = await searchCatalog(f.paseo, input.query, f.controller.signal);
  assert.ok(native.items[0]?.details?.messageMatch);
  assert.doesNotMatch(JSON.stringify(native), /secret|private/);
  const hidden = await listCatalog(f.paseo, { ...input, query: 'private' }, f.controller.signal);
  assert.deepEqual(hidden.items, []);
});

test('deep search finds an old assistant message and the fast scan accurately signals partial coverage', async () => {
  const f = fixture(272);
  f.entries[40] = entry(41, 'a distant assistant answer');
  const sessions = await messageCandidates(f.paseo, {}, f.controller.signal);
  for (const deep of [false, true]) {
    let completed = false;
    await scanMessages(f.paseo, sessions, 'distant', deep, f.controller.signal, async (event) => {
      const { done, more, items, scanned, failed } = messageSearch!.event.parse(event);
      assert.equal(more, !deep);
      assert.equal(scanned, 1);
      assert.equal(failed, 0);
      assert.equal(items[0]?.match?.seq, deep ? 41 : undefined);
      completed = done;
    });
    assert.ok(completed);
  }
  assert.deepEqual(
    f.calls.map((c) => c?.cursor?.seq),
    [undefined, undefined, 173, 73],
  );
});

test('message scans stop on cancellation, count bad pages and never loop on a stuck cursor', async () => {
  const f = fixture(12);
  const [summary] = await messageCandidates(f.paseo, {}, f.controller.signal);
  const list = Array.from({ length: 20 }, () => summary!);
  f.state.noProgress = true;
  await scanMessages(f.paseo, list, 'missing', false, f.controller.signal, async (event) => {
    if (event.done) {
      assert.equal(event.scanned, 12);
      assert.equal(event.failed, 12);
      assert.equal(event.more, true);
    }
  });
  assert.equal(f.calls.length, 12);
  f.calls.length = 0;
  f.state.noProgress = false;
  await assert.rejects(
    scanMessages(f.paseo, list, 'message', true, f.controller.signal, async () => {
      f.controller.abort();
    }),
    /abort/i,
  );
  assert.equal(f.calls.length, 3);
});
