import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

async function compileClient(source) {
  const buildResult = await build({
    entryPoints: [resolve(source, 'index.client.tsx')],
    bundle: true,
    format: 'cjs',
    jsx: 'automatic',
    platform: 'neutral',
    target: 'es2020',
    mainFields: ['module', 'main'],
    supported: { 'async-await': false },
    write: false,
    external: [
      '@getpaseo/plugin',
      '@getpaseo/plugin/client',
      '@getpaseo/plugin/client/ui',
      'react',
      'react/jsx-runtime',
      'react-native',
      '@tanstack/react-query',
      'zod',
    ],
  });
  return buildResult.outputFiles[0].text;
}

test('real host attachment adapter applies current locale, query-aware snippet, and compact presentation', async () => {
  const source = fileURLToPath(new URL('../plugins/session-reference', import.meta.url));
  const require = createRequire(resolve(source, 'package.json'));
  const host = require('@getpaseo/plugin/client/host');
  let locale = 'zh-CN';
  const i18n = new host.PluginTranslationRuntime({
    getLocale: () => locale,
    subscribe: () => () => {},
  });
  const code = await compileClient(source);
  const customRequire = (specifier) => {
    if (specifier === '@getpaseo/plugin/client/ui') {
      return {
        Combobox: function MockCombobox() {
          return null;
        },
        FlatList: () => null,
        Icon: () => null,
        ProviderIcon: () => null,
        ScrollView: () => null,
        TextInput: () => null,
        useToast: () => ({ show() {}, error() {} }),
      };
    }
    if (specifier === 'react-native') {
      return { Pressable: 'Pressable', Text: 'Text', View: 'View' };
    }
    return require(specifier);
  };
  const contribute = new Function(
    'require',
    `const module={exports:{}}; ${code}; return module.exports.default;`,
  )(customRequire);

  let attachmentSource;
  let composerItems = [];
  let screens = [];
  let commands = [];
  let slashCommands = [];
  let removed = 0;
  const track = (list, value) => {
    list.push(value);
    return () => {
      removed++;
    };
  };

  const cleanup = contribute({
    i18n,
    addAttachmentSource(value) {
      attachmentSource = value;
      return () => {
        removed++;
      };
    },
    addComposerItem(value) {
      return track(composerItems, value);
    },
    addScreen(value) {
      return track(screens, value);
    },
    addCommandCenterItem(value) {
      return track(commands, value);
    },
    addSlashCommand(value) {
      return track(slashCommands, value);
    },
  });

  assert.equal(composerItems.length, 1);
  assert.equal(composerItems[0].id, 'session-reference');
  assert.equal(screens.length, 1);
  assert.equal(screens[0].id, 'browser');
  assert.equal(commands.length, 2);
  assert.equal(slashCommands.length, 1);
  assert.equal(slashCommands[0].name, 'ref');

  const openedScreens = [];
  commands[0].onSelect({
    agent: { id: 'current-agent' },
    workspace: { id: 'ws-1', directory: '/repo/paseo-plugins' },
    openScreen: (input) => openedScreens.push(input),
  });
  assert.deepEqual(openedScreens[0], {
    screenId: 'browser',
    params: {
      targetAgentId: 'current-agent',
      workspaceId: 'ws-1',
      cwd: '/repo/paseo-plugins',
    },
  });

  slashCommands[0].onSubmit({
    args: 'login',
    agent: { id: 'current-agent' },
    workspace: { id: 'ws-1', directory: '/repo/paseo-plugins' },
    openScreen: (input) => openedScreens.push(input),
  });
  assert.deepEqual(openedScreens[1], {
    screenId: 'browser',
    params: {
      targetAgentId: 'current-agent',
      workspaceId: 'ws-1',
      cwd: '/repo/paseo-plugins',
      query: 'login',
    },
  });

  const invoke = async (name, input) => {
    assert.equal(name, 'sessions.search');
    return {
      query: input.query,
      items: [
        {
          id: 'source',
          identifier: '#abcd12',
          title:
            'A long conversation title that cannot fit into a narrow attachment picker with trailing login keyword',
          url: 'paseo://h/host/agent/source',
          text: 'reference-data',
          resourceType: 'session-reference',
          details: {
            cwd: '/long/path/paseo-plugins',
            provider: 'codex',
            timestamp: new Date().toISOString(),
            archived: true,
          },
        },
      ],
    };
  };
  try {
    for (const language of ['zh-CN', 'en']) {
      locale = language;
      const output = await host.searchPluginAttachments(attachmentSource, invoke, 'login');
      assert.ok(output.items[0].title.includes('login'));
      assert.equal(output.items[0].text, 'reference-data');
      assert.ok(!output.items[0].subtitle.includes('/long/path'));
      assert.match(
        output.items[0].subtitle,
        language === 'zh-CN' ? /刚刚.*已归档/ : /Just now.*Archived/,
      );
      assert.equal(
        i18n.resolve(attachmentSource.searchPlaceholder, language),
        language === 'zh-CN' ? '搜索会话' : 'Search conversations',
      );
      await assert.rejects(
        host.searchPluginAttachments(
          attachmentSource,
          async () => ({ items: [], error: 'history-unavailable' }),
          'login',
        ),
        language === 'zh-CN' ? /暂时无法读取会话/ : /Could not read conversations/,
      );
    }
  } finally {
    cleanup();
    assert.equal(removed, 6);
    i18n.dispose();
  }
});

test('older hosts without 0.18/0.19 composer or screen APIs still register attachment source cleanly', async () => {
  const source = fileURLToPath(new URL('../plugins/session-reference', import.meta.url));
  const require = createRequire(resolve(source, 'package.json'));
  const host = require('@getpaseo/plugin/client/host');
  const i18n = new host.PluginTranslationRuntime({
    getLocale: () => 'en',
    subscribe: () => () => {},
  });
  const code = await compileClient(source);
  const customRequire = (specifier) => {
    if (specifier === '@getpaseo/plugin/client/ui') return {};
    if (specifier === 'react-native') return { Pressable: 'Pressable', Text: 'Text', View: 'View' };
    return require(specifier);
  };
  const contribute = new Function(
    'require',
    `const module={exports:{}}; ${code}; return module.exports.default;`,
  )(customRequire);

  let registered = false;
  const cleanup = contribute({
    i18n,
    addAttachmentSource() {
      registered = true;
      return () => {
        registered = false;
      };
    },
  });
  assert.equal(registered, true);
  cleanup();
  assert.equal(registered, false);
  i18n.dispose();
});

test('compact browser scopes projects and searches, previews on demand and handles errors', async () => {
  const source = fileURLToPath(new URL('../plugins/session-reference', import.meta.url));
  const require = createRequire(resolve(source, 'package.json'));
  const React = createRequire(import.meta.url)('react');
  const TestRenderer = createRequire(import.meta.url)('react-test-renderer');
  const { act } = TestRenderer;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const query = require('@tanstack/react-query');
  const queryClient = new query.QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const host = require('@getpaseo/plugin/client/host');
  const i18n = new host.PluginTranslationRuntime({
    getLocale: () => 'zh-CN',
    subscribe: () => () => {},
  });
  const code = await compileClient(source);

  const View = (props) => React.createElement('View', props, props.children);
  const Text = (props) => React.createElement('Text', props, props.children);
  const Pressable = (props) => React.createElement('Pressable', props, props.children);

  const mockUi = {
    Combobox: () => null,
    Icon: (props) => React.createElement('Icon', props),
    ProviderIcon: (props) => React.createElement('ProviderIcon', props),
    ScrollView: (props) => React.createElement('ScrollView', props, props.children),
    TextInput: (props) => React.createElement('TextInput', props),
    FlatList: ({ data = [], renderItem, keyExtractor, ...rest }) =>
      React.createElement(
        'FlatList',
        rest,
        data.map((item, index) =>
          React.createElement(
            React.Fragment,
            { key: keyExtractor ? keyExtractor(item, index) : String(index) },
            renderItem({ item, index }),
          ),
        ),
      ),
    useToast: () => ({ show() {}, error() {} }),
  };

  const listCalls = [];
  const previewCalls = [];
  const streams = [];
  const sample = {
    agentId: 's-1',
    identifier: '#a1b2c3',
    title: '移动端布局检查会话',
    provider: 'codex',
    model: 'gpt-5.4-codex',
    workspaceName: '移动端布局检查会话',
    projectName: 'paseo-plugins',
    workspaceMatch: 'workspace',
    cwd: '/repo/paseo-plugins',
    status: 'idle',
    archived: false,
    updatedAt: new Date().toISOString(),
  };
  const titleHit = { ...sample, agentId: 'title', title: '关键词', updatedAt: '2025-01-01' };
  const detailHit = { ...sample, agentId: 'details', title: '更多记录', projectName: '关键词项目' };
  const mockClient = {
    defineTranslations: require('@getpaseo/plugin/client').defineTranslations,
    useTranslation: (defs) => ({
      locale: 'zh-CN',
      t: (key, vars) => i18n.t(defs, key, vars),
    }),
    useComposers: () => [],
    useSubscription: (contract, input, onEvent) => {
      assert.equal(contract.name, 'sessions.messages');
      React.useEffect(() => {
        const stream = { input, onEvent, released: false };
        streams.push(stream);
        return () => {
          stream.released = true;
        };
      }, []);
      return { status: 'live' };
    },
    useRpc: (contract) => async (input) => {
      if (contract.name === 'sessions.preview') {
        previewCalls.push(input);
        if (previewCalls.length === 1) return { error: 'history-unavailable' };
        return {
          recent: [],
          prompts: ['第三条消息', '第二条消息', '首条消息'].map((text, index) => ({
            seq: 3 - index,
            text,
            type: 'user_message',
            timestamp: sample.updatedAt,
          })),
          initial: { seq: 1, text: '首条消息', type: 'user_message', timestamp: sample.updatedAt },
        };
      }
      if (contract.name === 'sessions.projects') {
        return {
          projects: [
            { key: 'id:app', name: 'paseo-plugins', directory: '/repo/app', count: 2 },
            { key: 'id:other', name: 'other-work', directory: '/repo/other', count: 1 },
          ],
        };
      }
      assert.equal(contract.name, 'sessions.list');
      listCalls.push(input);
      if (input.query && input.scope === 'all' && !input.titlesOnly)
        return { items: [titleHit, detailHit] };
      if (input.query) return { items: [] };
      const away = {
        ...sample,
        agentId: 's-3',
        title: '跨项目记录',
        projectName: 'other-work',
        workspaceMatch: 'other',
      };
      if (input.scope === 'workspace') return { items: [] };
      if (input.selectedProject === 'id:other') return { items: [away] };
      return {
        items: [
          ...(input.scope === 'all' ? [away] : []),
          sample,
          ...(input.includeArchived
            ? [
                {
                  ...sample,
                  agentId: 's-2',
                  title: '先前记录',
                  workspaceMatch: 'directory',
                  archived: true,
                },
              ]
            : []),
        ],
      };
    },
  };

  const customRequire = (specifier) => {
    if (specifier === 'react') return React;
    if (specifier === 'react/jsx-runtime') return require('react/jsx-runtime');
    if (specifier === '@tanstack/react-query') return query;
    if (specifier === '@getpaseo/plugin/client') return mockClient;
    if (specifier === '@getpaseo/plugin/client/ui') return mockUi;
    if (specifier === 'react-native') return { Pressable, Text, View };
    return require(specifier);
  };

  const contribute = new Function(
    'require',
    `const module={exports:{}}; ${code}; return module.exports.default;`,
  )(customRequire);

  const screens = [];
  const cleanup = contribute({
    i18n,
    addAttachmentSource: () => () => {},
    addComposerItem: () => () => {},
    addScreen: (s) => {
      screens.push(s);
      return () => {};
    },
    addCommandCenterItem: () => () => {},
    addSlashCommand: () => () => {},
  });

  const Browser = screens[0].Component;
  const theme = {
    colors: {
      surface0: '#111',
      surface1: '#1a1a1a',
      surface2: '#242424',
      border: '#333',
      foreground: '#fff',
      foregroundMuted: '#999',
      accent: '#3b82f6',
      accentForeground: '#fff',
      statusWarning: '#f59e0b',
      statusDanger: '#ef4444',
    },
  };

  let renderer;
  try {
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(
          query.QueryClientProvider,
          { client: queryClient },
          React.createElement(Browser, {
            theme,
            host: { id: 'h1', label: 'Local' },
            layout: { compact: true, platform: 'ios' },
            params: { workspaceId: 'ws-1', cwd: '/repo/paseo-plugins' },
          }),
        ),
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const list = renderer.root.findByType('FlatList');
    assert.equal(list.props.keyboardShouldPersistTaps, 'handled');

    const button = (label) =>
      renderer.root.findAllByType('Pressable').find((n) => n.props.accessibilityLabel === label);
    const strings = () => renderer.root.findAllByType('Text').map((n) => n.children.join(''));
    const flush = async () =>
      act(async () => {
        await new Promise((r) => setTimeout(r, 15));
      });
    const press = async (label) => {
      await act(async () => {
        button(label).props.onPress();
      });
      await flush();
    };
    assert.equal(listCalls[0].scope, 'project');
    assert.equal(listCalls[0].includeArchived, true);
    assert.equal(listCalls[0].workspaceId, 'ws-1');
    assert.deepEqual(
      renderer.root
        .findAllByType('Text')
        .filter((n) => n.props.accessibilityRole === 'header')
        .map((n) => n.children.join('')),
      ['最近会话'],
    );
    assert.ok(!button('预览 跨项目记录'));
    assert.ok(button('预览 先前记录'));
    assert.ok(button('当前项目').props.accessibilityState.selected);
    const row = button('预览 移动端布局检查会话');
    assert.equal(row.props.style({ pressed: false }).flexDirection, 'row');
    assert.equal(row.findAllByType('Text')[0].props.numberOfLines, 2);
    assert.equal(previewCalls.length, 0);
    await press('预览 移动端布局检查会话');
    assert.deepEqual(previewCalls, [{ agentId: 's-1' }]);
    assert.ok(strings().includes('暂时无法加载该会话预览'));
    await press('重试');
    assert.equal(strings().filter((s) => s === '首条消息').length, 1);
    assert.deepEqual(
      strings().filter((s) => s.endsWith('条消息')),
      ['第三条消息', '第二条消息', '首条消息'],
    );
    assert.ok(strings().includes('最近提问'));
    await press('返回会话列表');
    assert.equal(streams.length, 0);
    await press('全部项目');
    assert.equal(listCalls.at(-1).scope, 'all');
    assert.ok(button('预览 跨项目记录'));
    await press('选择项目');
    const projectSearch = () =>
      renderer.root
        .findAllByType('TextInput')
        .find((n) => n.props.accessibilityLabel === '搜索项目名或目录').props;
    await act(async () => projectSearch().onChangeText('/repo/other'));
    assert.ok(!button('paseo-plugins'));
    assert.ok(button('other-work'));
    await act(async () => projectSearch().onSubmitEditing());
    await flush();
    assert.equal(listCalls.at(-1).selectedProject, 'id:other');
    assert.equal(listCalls.at(-1).scope, 'project');
    assert.ok(!button('预览 移动端布局检查会话'));
    assert.ok(button('预览 跨项目记录'));
    await press('other-work');
    await press('仅当前目录');
    assert.equal(listCalls.at(-1).scope, 'workspace');
    assert.ok(strings().includes('当前目录暂无其他会话'));
    await press('查看全部项目');
    assert.ok(!strings().includes('首条消息'));
    await press('含已归档');
    assert.equal(listCalls.at(-1).includeArchived, false);

    const field = () => renderer.root.findByType('TextInput').props;
    await act(async () => field().onChangeText('关键词'));
    await act(async () => new Promise((r) => setTimeout(r, 240)));
    await flush();
    assert.equal(streams.length, 1);
    await press('仅标题');
    assert.equal(listCalls.at(-1).titlesOnly, true);
    assert.ok(streams[0].released);
    await press('选择项目');
    await press('other-work');
    assert.equal(streams.length, 1);
    assert.equal(listCalls.at(-1).query, '关键词');
    await press('同时搜索消息和会话信息');
    assert.equal(streams.at(-1).input.selectedProject, 'id:other');
    const scoped = streams.at(-1);
    await press('全部项目');
    assert.ok(scoped.released);
    const search = streams.at(-1);
    assert.equal(search.input.scope, 'all');
    assert.equal(search.input.selectedProject, undefined);
    assert.equal(search.input.deep, false);
    assert.equal(search.input.query, '关键词');
    assert.equal(search.input.includeArchived, false);
    assert.equal(search.input.workspaceId, 'ws-1');
    const hit = {
      ...sample,
      match: {
        seq: 7,
        type: 'assistant_message',
        text: '远处的关键词',
        timestamp: sample.updatedAt,
      },
    };
    await act(async () =>
      search.onEvent({
        items: [hit, { ...titleHit, match: hit.match }],
        scanned: 12,
        total: 24,
        failed: 0,
        more: true,
        done: true,
      }),
    );
    assert.ok(search.released);
    await act(async () =>
      scoped.onEvent({ items: [], scanned: 1, total: 1, failed: 0, more: false, done: true }),
    );
    assert.ok(button('预览 移动端布局检查会话'));
    assert.ok(strings().includes('关键词'));
    assert.deepEqual(
      renderer.root
        .findAllByType('Text')
        .filter((n) => n.props.accessibilityRole === 'header')
        .map((n) => n.children.join('')),
      ['标题匹配', '会话信息匹配', '消息匹配'],
    );
    await press('搜索全部消息');
    const deep = streams.at(-1);
    assert.equal(deep.input.deep, true);
    await act(async () =>
      deep.onEvent({ items: [hit], scanned: 3, total: 24, failed: 0, more: false, done: false }),
    );
    assert.ok(strings().includes('已搜索 3 / 24 个会话'));
    assert.deepEqual(
      renderer.root
        .findAllByType('Pressable')
        .map((n) => n.props.accessibilityLabel)
        .filter((label) => label.startsWith('预览 ')),
      ['预览 关键词', '预览 更多记录', '预览 移动端布局检查会话'],
    );
    await press('停止');
    assert.ok(deep.released);
    await press('预览 移动端布局检查会话');
    assert.ok(strings().includes('匹配的消息'));
    await press('返回会话列表');
    assert.equal(field().value, '关键词');
    await press('搜索全部消息');
    const resumed = streams.at(-1);
    await press('清空搜索');
    assert.ok(resumed.released);
    assert.ok(!strings().includes('关键词'));
  } finally {
    if (renderer) {
      await act(async () => {
        renderer.unmount();
      });
    }
    cleanup();
    queryClient.clear();
    i18n.dispose();
  }
});

test('composer combobox handles Hermes without Intl.RelativeTimeFormat, clamps long queries, and strips details on attach', async () => {
  const source = fileURLToPath(new URL('../plugins/session-reference', import.meta.url));
  const require = createRequire(resolve(source, 'package.json'));
  const React = createRequire(import.meta.url)('react');
  const TestRenderer = createRequire(import.meta.url)('react-test-renderer');
  const { act } = TestRenderer;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  const host = require('@getpaseo/plugin/client/host');
  const i18n = new host.PluginTranslationRuntime({
    getLocale: () => 'zh-CN',
    subscribe: () => () => {},
  });
  const code = await compileClient(source);

  let lastComboboxProps;
  const added = [];
  const removed = [];
  const listCalls = [];
  const mockUi = {
    Combobox: (props) => {
      lastComboboxProps = props;
      return React.createElement('Combobox', props);
    },
    Icon: () => null,
    ProviderIcon: () => null,
    ScrollView: () => null,
    TextInput: () => null,
    FlatList: () => null,
    useToast: () => ({ show() {}, error() {} }),
  };

  let attachments = [];
  const mockClient = {
    defineTranslations: require('@getpaseo/plugin/client').defineTranslations,
    useTranslation: (defs) => ({
      locale: 'zh-CN',
      t: (key, vars) => i18n.t(defs, key, vars),
    }),
    useComposer: () => ({
      context: 'new-workspace',
      prompt: '',
      attachments,
      agent: {
        provider: 'codex',
        model: null,
        mode: null,
        thinking: null,
        options: {},
        metadata: {},
      },
      addAttachment: (entry) => {
        added.push(entry);
        attachments = [...attachments, entry];
      },
      removeAttachment: (entry) => {
        removed.push(entry);
      },
      focus: undefined,
    }),
    useRpc: (contract) => async (input) => {
      if (contract.name === 'sessions.list') {
        listCalls.push(input);
        return {
          items: [
            {
              agentId: 'agent-1',
              identifier: '#agent1',
              title: 'Hermes 兼容验证会话',
              provider: 'codex',
              model: 'gpt-5.4',
              workspaceId: 'ws-1',
              workspaceName: 'paseo-plugins',
              cwd: '/repo/paseo-plugins',
              status: 'idle',
              archived: false,
              updatedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
              lastUserMessageAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            },
          ],
        };
      }
      if (contract.name === 'sessions.prepare') {
        return {
          item: {
            id: 'agent-1:e1:10',
            identifier: '#agent1',
            title: 'Hermes 兼容验证会话',
            subtitle: 'raw',
            url: 'paseo://h/srv_1/agent/agent-1',
            text: 'Reference: token',
            resourceType: 'session-reference',
            details: {
              cwd: '/repo/paseo-plugins',
              timestamp: new Date(Date.now() - 5 * 60_000).toISOString(),
              archived: false,
              workspaceName: 'paseo-plugins',
              provider: 'codex',
              model: 'gpt-5.4',
              status: 'idle',
            },
          },
        };
      }
      throw new Error(`Unexpected RPC ${contract.name}`);
    },
  };

  const customRequire = (specifier) => {
    if (specifier === 'react') return React;
    if (specifier === 'react/jsx-runtime') return require('react/jsx-runtime');
    if (specifier === '@getpaseo/plugin/client') return mockClient;
    if (specifier === '@getpaseo/plugin/client/ui') return mockUi;
    if (specifier === 'react-native') return { Pressable: 'Pressable', Text: 'Text', View: 'View' };
    return require(specifier);
  };

  const contribute = new Function(
    'require',
    `const module={exports:{}}; ${code}; return module.exports.default;`,
  )(customRequire);

  const composerItems = [];
  const cleanup = contribute({
    i18n,
    addAttachmentSource: () => () => {},
    addComposerItem: (item) => {
      composerItems.push(item);
      return () => {};
    },
    addScreen: () => () => {},
    addCommandCenterItem: () => () => {},
    addSlashCommand: () => () => {},
  });

  const originalRtf = Intl.RelativeTimeFormat;
  let renderer;
  try {
    Object.defineProperty(Intl, 'RelativeTimeFormat', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const ComposerItem = composerItems[0].Component;
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(ComposerItem, {}));
    });
    const results = await lastComboboxProps.search({ query: 'a'.repeat(450) });
    assert.equal(listCalls[0].query.length, 300);
    assert.equal(results.length, 1);
    assert.match(results[0].description, /5分钟前/);
    await lastComboboxProps.onSelect({ item: results[0] });
    assert.equal(added.length, 1);
    assert.equal(added[0].sourceId, 'sessions');
    assert.equal('details' in added[0].item, false);
  } finally {
    Object.defineProperty(Intl, 'RelativeTimeFormat', {
      value: originalRtf,
      configurable: true,
      writable: true,
    });
    if (renderer) {
      await act(async () => {
        renderer.unmount();
      });
    }
    cleanup();
    i18n.dispose();
  }
});

test('toolbar and native picker bind the right pane, refresh drafts, and attach without sending', async () => {
  const source = fileURLToPath(new URL('../plugins/session-reference', import.meta.url));
  const require = createRequire(resolve(source, 'package.json'));
  const React = require('react');
  const { act, create } = createRequire(import.meta.url)('react-test-renderer');
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const query = require('@tanstack/react-query');
  const queryClient = new query.QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const host = require('@getpaseo/plugin/client/host');
  const i18n = new host.PluginTranslationRuntime({
    getLocale: () => 'en',
    subscribe: () => () => {},
  });
  const list = [];
  const searches = [];
  const prepared = [];
  const alerts = [];
  const sample = {
    agentId: 'local-1',
    identifier: '#local1',
    title: 'A previous conversation',
    workspaceMatch: 'workspace',
    workspaceName: 'App',
    cwd: '/repo/app',
    provider: 'codex',
    status: 'idle',
    archived: false,
    updatedAt: new Date().toISOString(),
  };
  const item = {
    id: 'local-1:e1:3',
    identifier: sample.identifier,
    title: sample.title,
    text: 'Reference: sample',
    url: 'paseo://h/h1/agent/local-1',
    resourceType: 'session-reference',
    details: {
      cwd: sample.cwd,
      timestamp: sample.updatedAt,
      archived: false,
      workspaceMatch: 'workspace',
    },
  };
  let focused = 0;
  const left = {
    context: 'agent',
    attachments: [],
    addAttachment(entry) {
      this.attachments = [...this.attachments, entry];
    },
    removeAttachment(entry) {
      this.attachments = this.attachments.filter((att) => att.item.id !== entry.itemId);
    },
    focus() {
      focused++;
    },
  };
  const right = { context: 'agent', attachments: [] };
  let active = left;
  let project = 'project-a';
  const platform = { OS: 'ios' };
  let drafts = ['draft-a'];

  const modules = {
    '@getpaseo/plugin/client': {
      defineTranslations: require('@getpaseo/plugin/client').defineTranslations,
      useTranslation: (defs) => ({ locale: 'en', t: (key, vars) => i18n.t(defs, key, vars) }),
      useComposer: () => active,
      useWorkspace: (id, selector) =>
        selector({ directory: '/repo/' + id, projectId: 'project-' + id }),
      useWorkspaces: () => ['draft-a', 'draft-b', 'active'].map((id) => ({ id, hostId: 'h1' })),
      useNewWorkspace: () => ({ host: { id: 'h1' }, project: { id: project } }),
      useProjects: ({ where }) =>
        ['project-a', 'project-b'].map((id) => ({ id })).filter((ref) => where({ ref })),
      useProject: (ref, selector) => selector({ rootPath: '/checkout/' + ref.id }),
      useRpc: (contract) => async (input) => {
        if (contract.name === 'sessions.list') {
          list.push(input);
          if (input.query) return { items: [] };
          if (input.offset)
            return {
              items: [sample, { ...sample, agentId: 'local-2', title: 'Older conversation' }],
            };
          return { items: [sample], nextOffset: 1 };
        }
        assert.equal(contract.name, 'sessions.prepare');
        prepared.push(input);
        if (prepared.length === 1) return { error: 'empty-history', item: null };
        return { item };
      },
    },
    '@getpaseo/plugin/client/ui': {
      Action: 'Action',
      Modal: Object.assign(({ children }) => children, { Content: 'Body' }),
      Icon: 'Icon',
      TextInput: 'TextInput',
      ScrollView: 'ScrollView',
      FlatList: ({ data, renderItem, ListFooterComponent }) =>
        React.createElement(
          'FlatList',
          {},
          data.map((item, index) =>
            React.createElement(React.Fragment, { key: item.agentId }, renderItem({ item, index })),
          ),
          ListFooterComponent,
        ),
      useToast: () => ({
        show() {},
        error(msg) {
          alerts.push(msg);
        },
      }),
    },
    'react-native': { Platform: platform, Pressable: 'Pressable', View: 'View', Text: 'Text' },
  };
  const code = await compileClient(source);
  const contribute = new Function(
    'require',
    `const module={exports:{}}; ${code}; return module.exports.default;`,
  )((name) => modules[name] ?? require(name));
  let Toolbar, Tab, Setup, attachment;
  const cleanup = contribute({
    i18n,
    addAttachmentSource(value) {
      attachment = value;
      return () => {};
    },
    addComposerItem({ Component }) {
      Toolbar = Component;
      return () => {};
    },
    addComposerPillItem({ Component }) {
      Tab = Component;
      return () => {};
    },
    addNewWorkspaceItem({ Component }) {
      Setup = Component;
      return () => {};
    },
    workspaceLayout(id) {
      return {
        get: () => ({
          focusedTabId: 'top',
          tabs: [
            { id: 'top', panelId: drafts.includes(id) ? 'paseo/draft' : 'paseo/agent', params: {} },
          ],
        }),
      };
    },
    composers({ agentId, focused }) {
      return [focused || agentId === 'right' ? right : left];
    },
    async rpc(contract, input) {
      assert.equal(contract.name, 'sessions.search');
      searches.push(input);
      return { items: [item] };
    },
  });
  const props = {
    host: { id: 'h1' },
    layout: { compact: false, platform: 'web' },
    theme: { colors: {} },
  };
  const ui = () =>
    React.createElement(
      query.QueryClientProvider,
      { client: queryClient },
      React.createElement(Tab, { ...props, agentId: 'left', workspaceId: 'app' }),
      React.createElement(Tab, { ...props, agentId: 'right', workspaceId: 'other' }),
      active.context === 'new-workspace' && React.createElement(Setup),
      React.createElement(Toolbar, props),
    );
  let renderer;
  const update = async (fn) => {
    await act(async () => {
      await fn();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  };
  const open = () => update(() => renderer.root.findByType('Action').props.onPress());
  const press = (label) =>
    update(() =>
      renderer.root
        .findAllByType('Pressable')
        .find((n) => n.props.accessibilityLabel === label)
        .props.onPress(),
    );
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  try {
    await update(() => {
      renderer = create(ui());
    });
    await open();
    assert.deepEqual(list[0], {
      workspaceId: 'app',
      projectId: 'project-app',
      cwd: '/repo/app',
      excludeAgentId: 'left',
      query: '',
      includeArchived: true,
      scope: 'project',
      limit: 40,
    });
    assert.equal(prepared.length, 0);
    await press('Load more conversations');
    assert.equal(list.at(-1).offset, 1);
    const previews = () =>
      renderer.root
        .findAllByType('Pressable')
        .filter((n) => n.props.accessibilityLabel.startsWith('Preview '));
    assert.equal(previews().length, 2);
    const output = await host.searchPluginAttachments(
      attachment,
      async (name, input) => {
        assert.equal(name, 'sessions.picker');
        return input;
      },
      'previous',
    );
    assert.deepEqual(searches[0], {
      query: 'previous',
      workspaceId: 'other',
      projectId: 'project-other',
      cwd: '/repo/other',
      excludeAgentId: 'right',
    });
    assert.match(output.items[0].subtitle, /This workspace/);
    await press('Attach');
    assert.equal(left.attachments.length, 0);
    assert.match(alerts[0], /no readable history/);
    const field = () => renderer.root.findByType('TextInput').props;
    await update(() =>
      field().onKeyPress({ nativeEvent: { key: 'ArrowDown' }, preventDefault() {} }),
    );
    await update(() => field().onSubmitEditing());
    await update(() => renderer.update(ui()));
    assert.equal(left.attachments.length, 1);
    await press('All projects');
    assert.equal(list.at(-1).scope, 'all');
    assert.equal(left.attachments.length, 1);
    assert.equal('details' in left.attachments[0].item, false);
    await press('Remove');
    await update(() => renderer.update(ui()));
    assert.equal(left.attachments.length, 0);
    await press('Attach');
    await update(() => renderer.update(ui()));
    await update(() => field().onChangeText('missing'));
    await update(() => new Promise((r) => setTimeout(r, 220)));
    assert.equal(previews().length, 0);
    await press('Remove A previous conversation');
    await update(() => renderer.update(ui()));
    assert.equal(left.attachments.length, 0);
    await press('Clear search');
    await press('Attach');
    await update(() => renderer.update(ui()));
    await press('Done');
    assert.equal(focused, 1);
    assert.equal(renderer.root.findAllByType('Body').length, 0);
    assert.equal(right.attachments.length, 0);

    platform.OS = 'web';
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      value: { pathname: '/h/h1/workspace/draft-ws' },
    });
    const switchTo = async (context) => {
      active = { context, attachments: [] };
      await update(() => renderer.update(ui()));
      await open();
      return list.at(-1);
    };
    assert.equal((await switchTo('draft')).workspaceId, 'draft-ws');
    // The toolbar may hold a different composer snapshot than client.composers().
    globalThis.location.pathname = '/h/h1/workspace/other';
    const bound = await switchTo('agent');
    assert.equal(bound.excludeAgentId, 'right');
    assert.equal(bound.projectId, 'project-other');
    globalThis.location.pathname = '/h/different/workspace/foreign';
    assert.equal((await switchTo('agent')).excludeAgentId, undefined);
    assert.equal((await switchTo('draft')).workspaceId, undefined);
    assert.equal((await switchTo('new-workspace')).cwd, '/checkout/project-a');
    project = 'project-b';
    assert.equal((await switchTo('new-workspace')).cwd, '/checkout/project-b');
    platform.OS = 'ios';
    props.layout.platform = 'ios';
    assert.equal((await switchTo('draft')).workspaceId, 'draft-a');
    drafts.push('draft-b');
    assert.equal((await switchTo('draft')).workspaceId, undefined);
  } finally {
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
    else delete globalThis.location;
    if (renderer) await act(async () => renderer.unmount());
    cleanup();
    queryClient.clear();
    i18n.dispose();
  }
});
