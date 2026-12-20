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

test('browser screen avoids Yoga column flex:1 collapse in compact mobile mode', async () => {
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

  const mockClient = {
    defineTranslations: require('@getpaseo/plugin/client').defineTranslations,
    useTranslation: (defs) => ({
      locale: 'zh-CN',
      t: (key, vars) => i18n.t(defs, key, vars),
    }),
    useComposers: () => [],
    useRpc: () => async () => ({
      items: [
        {
          agentId: 's-1',
          identifier: '#a1b2c3',
          title: '移动端布局检查会话',
          provider: 'codex',
          model: 'gpt-5.4-codex',
          workspaceName: 'paseo-plugins',
          cwd: '/repo/paseo-plugins',
          status: 'idle',
          archived: false,
          updatedAt: new Date().toISOString(),
          lastUserMessageAt: new Date().toISOString(),
        },
      ],
    }),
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

    const compactCardRows = renderer.root
      .findAllByType('View')
      .filter((v) => v.props.style?.flexDirection === 'column' && v.props.style?.padding === 12);
    assert.equal(compactCardRows.length, 1);
    for (const child of compactCardRows[0].children) {
      if (typeof child === 'object' && child?.props?.style) {
        assert.notEqual(
          child.props.style.flex,
          1,
          'Compact session card column child must not set flex:1 (collapses height in RN Yoga)',
        );
      }
    }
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
