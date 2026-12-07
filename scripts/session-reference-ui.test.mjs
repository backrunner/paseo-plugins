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
