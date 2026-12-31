import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compactTitle,
  composerAttachment,
  extractAttachedAgentId,
  presentSession,
  presentSummaryDescription,
  resolveLocale,
  timeLabel,
  toAttachmentItem,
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
test('Paseo summary and project remain distinct when the native picker matches the original title', () => {
  const title = '改进引用会话的搜索与跨项目选择体验';
  const source = {
    ...item,
    title,
    details: { ...item.details, projectName: 'Studio', workspaceName: title },
  };
  const native = presentSession(source, 'zh-CN', now, 'studio 旧需求');
  assert.equal(native.title, compactTitle(title));
  assert.equal(native.subtitle, 'Studio · 旧需求 · 12分钟前');
  const attached = composerAttachment(source, 'zh-CN');
  assert.equal(attached.title, title);
  assert.equal(attached.text, item.text);
  assert.ok(attached.subtitle?.startsWith('Studio · '));
  assert.equal('details' in attached, false);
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
  assert.match(desc, /Paseo Plugins · 12分钟前 · 运行中 · claude · #a1/);
});

test('works cleanly on runtimes without Intl.RelativeTimeFormat or Intl.DateTimeFormat (Hermes)', () => {
  const originalRtf = Intl.RelativeTimeFormat;
  const originalDtf = Intl.DateTimeFormat;
  try {
    Object.defineProperty(Intl, 'RelativeTimeFormat', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    assert.equal(timeLabel('2026-11-15T03:48:00Z', 'zh-CN', now), '12分钟前');
    assert.equal(timeLabel('2026-11-15T03:48:00Z', 'en', now), '12m ago');
    assert.equal(timeLabel('2026-11-15T01:00:00Z', 'zh-CN', now), '3小时前');
    assert.equal(timeLabel('2026-11-15T01:00:00Z', 'en', now), '3h ago');
    assert.equal(timeLabel('2026-11-14T04:00:00Z', 'zh-CN', now), '昨天');
    assert.equal(timeLabel('2026-11-14T04:00:00Z', 'en', now), 'yesterday');
    assert.equal(timeLabel('2026-11-12T04:00:00Z', 'zh-CN', now), '3天前');
    assert.equal(timeLabel('2026-11-12T04:00:00Z', 'en', now), '3d ago');
    assert.equal(presentSession(item, 'zh-CN', now).subtitle, 'paseo-plugins · 12分钟前');

    Object.defineProperty(Intl, 'DateTimeFormat', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    assert.equal(timeLabel('2026-10-05T04:00:00Z', 'zh-CN', now), '10/5');
    assert.equal(timeLabel('2025-10-05T04:00:00Z', 'en', now), '2025/10/5');
  } finally {
    Object.defineProperty(Intl, 'RelativeTimeFormat', {
      value: originalRtf,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Intl, 'DateTimeFormat', {
      value: originalDtf,
      configurable: true,
      writable: true,
    });
  }
});

test('handles missing/undefined locale, nullish inputs, and strips internal details from attachments', () => {
  assert.equal(resolveLocale(undefined), 'en');
  assert.equal(resolveLocale(null), 'en');
  assert.equal(resolveLocale('   '), 'en');
  assert.equal(extractAttachedAgentId(null), null);
  assert.equal(extractAttachedAgentId(undefined), null);
  const presented = presentSession(item, undefined as unknown as string, now);
  assert.ok(presented.subtitle!.includes('paseo-plugins'));
  const stripped = toAttachmentItem(presented);
  assert.equal('details' in stripped, false);
  assert.deepEqual(Object.keys(stripped).sort(), [
    'id',
    'identifier',
    'resourceType',
    'subtitle',
    'text',
    'title',
    'url',
  ]);
});

test('native picker distinguishes directory history and keeps model and folder matches visible', () => {
  const directory = {
    ...item,
    details: { ...item.details, workspaceMatch: 'directory' as const, model: 'opus' },
  };
  const result = presentSession(directory, 'zh-CN', now, 'paseo-plugins opus');
  assert.equal(result.subtitle, '同目录历史 · paseo-plugins · opus · 12分钟前');
  assert.equal(presentSession(directory, 'en', now).subtitle, 'Same directory · 12 min. ago');
  assert.equal(result.text, item.text);
});

test('native content results retain the filter text without changing the agent attachment', () => {
  const result = toAttachmentItem(
    presentSession(
      { ...item, details: { ...item.details, messageMatch: true } },
      'zh-CN',
      now,
      '接口超时',
    ),
  );
  assert.match(result.subtitle!, /消息 · 接口超时/);
  assert.equal(result.text, item.text);
  assert.equal('details' in result, false);
});
