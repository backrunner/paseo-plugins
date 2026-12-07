import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compactTitle,
  extractAttachedAgentId,
  presentSession,
  presentSummaryDescription,
} from './presentation';

const now = Date.parse('2026-11-15T04:00:00Z');
const item = {
  id: 'source',
  identifier: '#abcd12',
  title: 'Fix login',
  subtitle: 'old',
  url: 'paseo://h/host/agent/source',
  text: 'Full source title and reference token stay unchanged',
  resourceType: 'session-reference',
  details: {
    cwd: '/projects/paseo-plugins',
    timestamp: '2026-11-15T03:48:00Z',
    archived: false,
  },
};

test('compact metadata keeps project and localised time without full paths or ISO timestamps', () => {
  const chinese = presentSession(item, 'zh-CN', now);
  assert.equal(chinese.subtitle, 'paseo-plugins · 12分钟前');
  assert.equal(presentSession(item, 'en', now).subtitle, 'paseo-plugins · 12 min. ago');
  assert.equal(chinese.text, item.text);
  assert.equal(chinese.id, item.id);
  assert.equal(chinese.url, item.url);
});
test('long CJK and Latin titles are bounded and single-line', () => {
  assert.equal(compactTitle(' Short\n title '), 'Short title');
  assert.equal(
    compactTitle('我们需要检查这个非常长的会话标题在窄窗口中是否能够正常展示'),
    '我们需要检查这个非常长的…',
  );
  assert.ok(compactTitle('W'.repeat(100)).length < 20);
});
test('query-aware compactTitle and presentSession keep matched terms visible for Combobox filtering', () => {
  const longTitle = '我们需要检查这个非常长的会话标题在窄窗口中是否能够正常展示手机端预览';
  const snippet = compactTitle(longTitle, 26, '手机端');
  assert.ok(snippet.includes('手机端'));
  assert.ok(snippet.startsWith('…'));

  const withProvider = presentSession(
    {
      ...item,
      title: longTitle,
      details: {
        ...item.details,
        provider: 'codex',
        cwd: '/Volumes/BRData/projects/paseo-plugins',
      },
    },
    'zh-CN',
    now,
    'codex BRData',
  );
  assert.ok(withProvider.subtitle!.includes('codex'));
  assert.ok(withProvider.subtitle!.includes('BRData'));
});
test('archive and untitled labels follow the client language', () => {
  const archived = { ...item, title: '', details: { ...item.details, archived: true } };
  assert.equal(presentSession(archived, 'zh-CN', now).title, '未命名会话');
  assert.match(presentSession(archived, 'en', now).subtitle!, /Archived$/);
});
test('invalid timestamps, locales and Windows paths remain usable', () => {
  const windows = {
    ...item,
    details: { ...item.details, cwd: 'C:\\projects\\app\\', timestamp: 'bad' },
  };
  assert.equal(presentSession(windows, 'invalid_locale', now).subtitle, 'app');
  assert.equal(presentSession({ ...item, details: undefined }, 'en', now).subtitle, 'old');
});
test('extractAttachedAgentId and presentSummaryDescription work across URL and composite IDs', () => {
  assert.equal(
    extractAttachedAgentId({
      id: 'agent-123:epoch-1:42',
      url: 'paseo://h/srv/agent/agent-123',
    }),
    'agent-123',
  );
  assert.equal(
    extractAttachedAgentId({ id: 'agent-999:e:1', url: 'https://example.com/x' }),
    'agent-999',
  );
  const desc = presentSummaryDescription(
    {
      agentId: 'a1',
      identifier: '#a1',
      title: 'Demo',
      cwd: '/repo/paseo-plugins',
      workspaceId: 'ws1',
      workspaceName: 'Paseo Plugins',
      provider: 'claude',
      model: 'opus',
      status: 'running',
      archived: false,
      updatedAt: '2026-11-15T03:48:00Z',
      lastUserMessageAt: '2026-11-15T03:48:00Z',
    },
    'zh-CN',
    now,
  );
  assert.match(desc, /Paseo Plugins · claude · 12分钟前 · 运行中/);
});
