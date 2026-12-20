import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire, isBuiltin } from 'node:module';
import os from 'node:os';
import path, { relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const pluginRoot = fileURLToPath(new URL('../plugins/secure-write', import.meta.url));
const pluginRequire = createRequire(resolve(pluginRoot, 'package.json'));
const ts = pluginRequire('typescript');

const hostModules = [
  '@getpaseo/plugin',
  '@getpaseo/plugin/client',
  '@getpaseo/plugin/client/ui',
  '@getpaseo/plugin/server',
  'zod',
];

async function compileBundle(target) {
  const result = await build({
    entryPoints: [
      resolve(pluginRoot, target === 'client' ? 'index.client.tsx' : 'index.server.ts'),
    ],
    bundle: true,
    format: 'cjs',
    jsx: 'automatic',
    platform: target === 'server' ? 'node' : 'neutral',
    target: target === 'server' ? 'node20' : 'es2020',
    mainFields: target === 'client' ? ['module', 'main'] : undefined,
    supported: target === 'client' ? { 'async-await': false } : undefined,
    external:
      target === 'client'
        ? [...hostModules, 'react', 'react/jsx-runtime', 'react-native', '@tanstack/react-query']
        : hostModules,
    metafile: true,
    logLevel: 'silent',
    treeShaking: true,
    write: false,
  });

  if (result.warnings.length) {
    throw new Error(result.warnings.map((w) => w.text).join('\n'));
  }

  for (const [filePath, details] of Object.entries(result.metafile.inputs)) {
    const local = relative(pluginRoot, resolve(filePath));
    if (local.startsWith('..') || local.includes('node_modules')) continue;
    const owner = local.startsWith('shared/') ? 'shared' : target;
    if (target === 'client' && local.startsWith('server/')) {
      throw new Error(`Server code imported in client bundle: ${local}`);
    }
    if (target === 'server' && local.startsWith('client/')) {
      throw new Error(`Client code imported in server bundle: ${local}`);
    }
    for (const edge of details.imports) {
      if (owner !== 'server' && isBuiltin(edge.path)) {
        throw new Error(`Node builtin "${edge.path}" imported in ${owner}: ${local}`);
      }
      if (
        owner !== 'client' &&
        /^(react|react-native|@tanstack\/react-query)(\/|$)/.test(edge.path)
      ) {
        throw new Error(`UI dependency "${edge.path}" imported in ${owner}: ${local}`);
      }
    }
    if (owner === 'client') {
      const source = await readFile(resolve(filePath), 'utf8');
      if (/document\.|window\.|localStorage|navigator\.|className=|onClick=/.test(source)) {
        throw new Error(`Browser-only pattern in ${local}`);
      }
      const ast = ts.createSourceFile(
        filePath,
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const visit = (node) => {
        if (
          (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
          /^[a-z]/.test(node.tagName.getText(ast))
        ) {
          throw new Error(`HTML element <${node.tagName.getText(ast)}> in ${local}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  }

  return result.outputFiles[0].text;
}

function evalBundle(code, requireFn) {
  const context = {
    console,
    process,
    Buffer,
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    structuredClone,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  };
  context.global = context;
  const factory = vm.runInNewContext(
    `(function(require) { const module = { exports: {} }; const exports = module.exports; ${code}\nreturn module.exports; })`,
    context,
  );
  return factory(requireFn).default;
}

test('secure-write server and client bundles compile cleanly across runtime boundaries', async () => {
  const [serverCode, clientCode] = await Promise.all([
    compileBundle('server'),
    compileBundle('client'),
  ]);
  assert.ok(serverCode.length > 0);
  assert.ok(clientCode.length > 0);
});

test('secure-write compiled server + client end-to-end bypass flow writes secrets without leaking to agent', async () => {
  const [serverCode, clientCode] = await Promise.all([
    compileBundle('server'),
    compileBundle('client'),
  ]);

  const workspace = await mkdtemp(path.join(os.tmpdir(), 'secure-write-e2e-'));
  try {
    let serverCleanup;
    let clientCleanup;
    let renderer;
    let i18n;
    try {
      // 1. Boot compiled server entry
      const serverContribute = evalBundle(serverCode, pluginRequire);
      const rpcHandlers = new Map();
      const subHandlers = new Map();
      const hooks = new Map();
      const notifications = [];
      const timelineItems = [];
      let settingsValues = {
        pathPolicy: 'warn-outside',
        autoPopup: true,
        notifyOnRequest: true,
        allowBackgroundAgents: false,
        timeoutSeconds: 300,
        newFileMode: '0600',
      };

      serverCleanup = serverContribute({
        registerSettings(def) {
          settingsValues = def.schema.parse(settingsValues);
          return {
            read: async () => ({ status: 'ready', revision: 'rev-1', values: settingsValues }),
            subscribe: () => () => {},
          };
        },
        handle(contract, handler) {
          if ('event' in contract) {
            subHandlers.set(contract.name, { contract, handler });
          } else {
            rpcHandlers.set(contract.name, { contract, handler });
          }
        },
        addHook(name, handler) {
          hooks.set(name, handler);
          return () => hooks.delete(name);
        },
        notifications: {
          async send(input) {
            notifications.push(input);
            return { status: 'sent', notificationId: 'notif-1' };
          },
        },
      });

      const mockPaseo = {
        agents: {
          ref: (agentId) => ({
            timeline: {
              append: async (item) => {
                timelineItems.push({ agentId, item });
              },
            },
          }),
        },
      };

      // Verify agent.open.before attaches tool for interactive agent and skips history/background
      const openHook = hooks.get('agent.open.before');
      assert.ok(openHook);

      const historyRes = await openHook(
        {
          request: {
            agentId: 'a1',
            workspaceId: 'ws-1',
            provider: 'codex',
            cwd: workspace,
            title: 'Demo',
            background: false,
            labels: {},
            metadata: {},
            tools: [],
            mcpServers: {},
            reason: 'resume',
            purpose: 'history',
            env: {},
          },
        },
        { paseo: mockPaseo },
      );
      assert.equal(historyRes, undefined);

      const bgRes = await openHook(
        {
          request: {
            agentId: 'a2',
            workspaceId: 'ws-1',
            provider: 'codex',
            cwd: workspace,
            title: 'BG',
            background: true,
            labels: {},
            metadata: {},
            tools: [],
            mcpServers: {},
            reason: 'create',
            purpose: 'interactive',
            env: {},
          },
        },
        { paseo: mockPaseo },
      );
      assert.equal(bgRes, undefined);

      const openRes = await openHook(
        {
          request: {
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            provider: 'codex',
            cwd: workspace,
            title: 'Setup Agent',
            background: false,
            labels: {},
            metadata: {},
            tools: [],
            mcpServers: {},
            reason: 'create',
            purpose: 'interactive',
            env: {},
          },
        },
        { paseo: mockPaseo },
      );
      assert.equal(openRes.tools.length, 1);
      assert.equal(openRes.tools[0].name, 'secure_write_file');
      assert.ok(openRes.appendSystemPrompt.some((s) => s.includes('secure_write_file')));

      // 2. Boot compiled client entry wired to our server RPCs and subscriptions
      const realPlugin = pluginRequire('@getpaseo/plugin');
      const hostRuntime = pluginRequire('@getpaseo/plugin/client/host');
      i18n = new hostRuntime.PluginTranslationRuntime({
        getLocale: () => 'zh-CN',
        subscribe: () => () => {},
      });

      let rpcOverride;
      const invokeRpc = async (contract, input) => {
        if (rpcOverride) return rpcOverride(contract, input);
        if (contract.name.startsWith('settings.')) {
          return { status: 'ready', revision: 'rev-1', values: settingsValues };
        }
        const entry = rpcHandlers.get(contract.name);
        assert.ok(entry, `Missing RPC handler for ${contract.name}`);
        const parsedInput = entry.contract.input.parse(input);
        const rawOut = await entry.handler(parsedInput, { paseo: mockPaseo });
        return contract.output.parse(rawOut);
      };

      const mockRN = {
        View: (props) => React.createElement('View', props, props.children),
        Text: (props) => React.createElement('Text', props, props.children),
        Pressable: (props) => React.createElement('Pressable', props, props.children),
      };

      const ModalStub = (props) =>
        props.open ? React.createElement('Modal', { title: props.title }, props.children) : null;
      ModalStub.Content = (props) => React.createElement('ModalContent', props, props.children);

      const toasts = [];
      const mockUi = {
        Icon: (props) => React.createElement('Icon', props),
        Modal: ModalStub,
        TextInput: (props) => React.createElement('TextInput', props),
        ScrollView: (props) => React.createElement('ScrollView', props, props.children),
        SidebarRow: (props) => React.createElement('SidebarRow', props),
        SettingsSection: (props) => React.createElement('SettingsSection', props, props.children),
        SettingsCard: (props) => React.createElement('SettingsCard', props, props.children),
        SettingsSelect: (props) => React.createElement('SettingsSelect', props),
        SettingsSwitch: (props) => React.createElement('SettingsSwitch', props),
        useToast: () => ({
          show: (msg, opts) => toasts.push({ msg, opts }),
          error: (msg) => toasts.push({ msg, error: true }),
        }),
      };

      const mockClientModule = {
        defineTranslations: pluginRequire('@getpaseo/plugin/client').defineTranslations,
        useTranslation: (defs) => ({
          locale: 'zh-CN',
          t: (key, vars) => i18n.t(defs, key, vars),
        }),
        useRpc: (contract) => (input) => invokeRpc(contract, input),
        useSettings: () => ({
          status: 'ready',
          values: settingsValues,
          revision: 'rev-1',
          saving: false,
          saveError: null,
          save: async (next) => {
            settingsValues = next;
            return true;
          },
          reset: async () => true,
          reload: async () => {},
        }),
      };

      const clientRequire = (id) => {
        if (id === 'react') return React;
        if (id === 'react/jsx-runtime') return pluginRequire('react/jsx-runtime');
        if (id === 'react-native') return mockRN;
        if (id === '@getpaseo/plugin') return realPlugin;
        if (id === '@getpaseo/plugin/client') return mockClientModule;
        if (id === '@getpaseo/plugin/client/ui') return mockUi;
        if (id === 'zod') return pluginRequire('zod');
        return pluginRequire(id);
      };

      const clientContribute = evalBundle(clientCode, clientRequire);

      const registered = {
        screens: [],
        settingsScreens: [],
        timelineRenderers: [],
        sidebarItems: [],
        commands: [],
        pills: new Map(),
      };

      clientCleanup = clientContribute({
        i18n,
        rpc: invokeRpc,
        subscribe(contract, input, onEvent, options) {
          const sub = subHandlers.get(contract.name);
          assert.ok(sub, `Missing subscription handler for ${contract.name}`);
          const ac = new AbortController();
          options?.signal?.addEventListener('abort', () => ac.abort(), { once: true });
          sub.handler(sub.contract.input.parse(input), {
            paseo: mockPaseo,
            signal: ac.signal,
            push: async (event) => {
              if (!ac.signal.aborted) {
                onEvent(contract.event.parse(event));
              }
            },
          });
          const stop = () => ac.abort();
          stop.ready = Promise.resolve();
          stop.release = async () => ac.abort();
          return stop;
        },
        addScreen(c) {
          registered.screens.push(c);
          return () => {};
        },
        addSettingsScreen(c) {
          registered.settingsScreens.push(c);
          return () => {};
        },
        addTimelineRenderer(c) {
          registered.timelineRenderers.push(c);
          return () => {};
        },
        addSidebarFooterItem(c) {
          registered.sidebarItems.push(c);
          return () => {};
        },
        addCommandCenterItem(c) {
          registered.commands.push(c);
          return () => {};
        },
        addComposerPill(c) {
          const key = `${c.agentId}:${c.id}`;
          registered.pills.set(key, c.button);
          return {
            update(patch) {
              registered.pills.set(key, { ...registered.pills.get(key), ...patch });
            },
            remove() {
              registered.pills.delete(key);
            },
          };
        },
        openScreen() {},
        onNotificationOpen() {
          return () => {};
        },
      });

      assert.equal(registered.screens.length, 1);
      assert.equal(registered.settingsScreens.length, 1);
      assert.equal(registered.timelineRenderers.length, 1);
      assert.equal(registered.sidebarItems.length, 1);
      assert.equal(registered.commands.length, 1);

      const theme = {
        colors: {
          surface0: '#000',
          surface1: '#111',
          surface2: '#222',
          border: '#333',
          foreground: '#fff',
          foregroundMuted: '#aaa',
          accent: '#0af',
          accentForeground: '#fff',
          statusSuccess: '#0f0',
          statusWarning: '#fa0',
          statusDanger: '#f00',
        },
      };
      const layout = { compact: false, platform: 'web' };
      const host = { id: 'host-1', label: 'Local' };

      // Mount sidebar item (global modal host)
      const SidebarComp = registered.sidebarItems[0].Component;
      await act(async () => {
        renderer = TestRenderer.create(
          React.createElement(SidebarComp, {
            theme,
            host,
            layout,
            currentScreen: null,
            openScreen: () => {},
            openPopover: () => {},
          }),
        );
      });

      // Initially no modal and no composer pill
      assert.equal(renderer.root.findAllByType(ModalStub).length, 0);
      assert.equal(registered.pills.size, 0);

      // 3. Agent invokes secure_write_file in template mode!
      const secretVal = 'ghp_SUPER_SECRET_TOKEN_987654321';
      const tool = openRes.tools[0];
      const toolAc = new AbortController();
      const toolCallPromise = tool.execute(
        tool.input.parse({
          path: 'config/service.yaml',
          mode: 'template',
          reason: 'Configure GitHub token for release workflow',
          template: 'github:\n  token: "{{GH_TOKEN}}"\n',
          fields: [
            {
              id: 'GH_TOKEN',
              label: 'GitHub Token',
              placeholder: 'ghp_...',
              description: 'Create a token in settings.',
            },
          ],
        }),
        {
          agent: {
            id: 'agent-1',
            workspaceId: 'ws-1',
            provider: 'codex',
            cwd: workspace,
            title: 'Setup Agent',
            background: false,
            parentAgentId: null,
            metadata: {},
          },
          paseo: mockPaseo,
          signal: toolAc.signal,
        },
      );

      for (let i = 0; i < 20 && renderer.root.findAllByType(ModalStub).length === 0; i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 25));
        });
      }

      // Modal auto-opened, composer pill appeared, sidebar row appeared, timeline item appended, notification sent!
      const modals = renderer.root.findAllByType(ModalStub);
      assert.equal(modals.length, 1);
      assert.equal(registered.pills.size, 1);
      assert.equal(notifications.length, 1);
      assert.equal(timelineItems.length, 1);
      assert.equal(timelineItems[0].item.data.status, 'pending');

      // Verify all i18next {{...}} placeholders are interpolated properly (no raw braces left)
      const sidebarRows = renderer.root.findAllByType(mockUi.SidebarRow);
      assert.equal(sidebarRows.length, 1);
      assert.equal(sidebarRows[0].props.label, '安全写入 · 1');

      const renderedTexts = renderer.root
        .findAllByType(mockRN.Text)
        .map((node) =>
          Array.isArray(node.props.children)
            ? node.props.children.join('')
            : String(node.props.children ?? ''),
        );
      const countdownLine = renderedTexts.find((line) => line.startsWith('剩余 '));
      assert.ok(countdownLine, 'Countdown text should be rendered');
      assert.match(countdownLine, /^剩余 \d+:\d{2}$/);
      assert.equal(
        renderedTexts.some((line) => /\{(remaining|count|path|mode)\}/.test(line)),
        false,
        'No uninterpolated translation placeholders may remain',
      );

      const button = (label) =>
        renderer.root
          .findAllByType(mockRN.Pressable)
          .find(
            (b) =>
              b.props.accessibilityLabel === label ||
              b.findAllByType(mockRN.Text).some((t) => t.props.children === label),
          );
      const shows = (text) =>
        renderer.root.findAllByType(mockRN.Text).some((node) => node.props.children === text);
      const press = async (label) => {
        const target = button(label);
        assert.ok(target, label);
        assert.ok(!target.props.disabled, label);
        await act(async () => {
          target.props.onPress();
          await new Promise((r) => setTimeout(r, 5));
        });
      };
      const template = 'github:\n  token: "{{GH_TOKEN}}"\n';
      assert.ok(!shows(template));
      assert.ok(!shows('Create a token in settings.'));
      await press('查看模板');
      assert.ok(shows(template));
      await press('收起模板');
      await press('查看GitHub Token的说明');
      assert.ok(shows('Create a token in settings.'));
      assert.ok(button('安全写入').props.disabled);
      // User types secret into masked TextInput and clicks "安全写入"
      const inputs = renderer.root.findAllByType(mockUi.TextInput);
      assert.equal(inputs.length, 1);
      assert.equal(inputs[0].props.secureTextEntry, true);

      await act(async () => {
        inputs[0].props.onChangeText(secretVal);
      });

      await press('显示密钥');
      assert.equal(inputs[0].props.secureTextEntry, false);
      await press('隐藏密钥');
      assert.equal(inputs[0].props.secureTextEntry, true);
      rpcOverride = () => {
        throw new Error('Transport echoed ' + secretVal);
      };
      await press('安全写入');
      assert.ok(shows('无法确认操作结果，请检查主机连接。'));
      assert.ok(
        !renderer.root
          .findAllByType(mockRN.Text)
          .some((n) => String(n.props.children).includes(secretVal)),
      );
      rpcOverride = () => ({ ok: false, status: 'busy' });
      await press('拒绝');
      assert.equal(toasts.length, 0);
      assert.ok(shows('文件正在写入，请稍后重试。'));
      rpcOverride = undefined;
      const buttons = renderer.root.findAllByType(mockRN.Pressable);
      const submitBtn = buttons.find((b) =>
        b.findAllByType(mockRN.Text).some((t) => t.props.children === '安全写入'),
      );
      assert.ok(submitBtn, 'Submit button should be rendered');

      // Keep the action inside act until the write settles and React flushes the RPC response.
      const toolResult = await act(async () => {
        submitBtn.props.onPress();
        return toolCallPromise;
      });

      assert.equal(toolResult.isError, undefined);
      assert.equal(JSON.stringify(toolResult).includes(secretVal), false);
      assert.equal(JSON.stringify(timelineItems).includes(secretVal), false);
      assert.equal(JSON.stringify(notifications).includes(secretVal), false);
      assert.equal(JSON.stringify(toasts).includes(secretVal), false);
      assert.equal(toasts[0]?.msg, '已写入 config/service.yaml');

      // File on disk has the exact secret substituted cleanly
      const writtenYaml = await readFile(path.join(workspace, 'config/service.yaml'), 'utf8');
      assert.equal(writtenYaml, `github:\n  token: "${secretVal}"\n`);

      // Modal closed, composer pill removed, timeline updated to written
      assert.equal(renderer.root.findAllByType(ModalStub).length, 0);
      assert.equal(registered.pills.size, 0);
      assert.equal(timelineItems[1].item.data.status, 'written');

      // A multiline value exists in an editor only after explicit reveal. Closing
      // the modal clears the draft and keeps the request available for decline.
      const second = tool.execute(
        tool.input.parse({
          path: 'cert.pem',
          mode: 'raw',
          reason: 'Fixture',
          fields: [{ id: 'pem', label: 'Certificate', multiline: true, required: false }],
        }),
        {
          agent: {
            id: 'agent-1',
            workspaceId: 'ws-1',
            provider: 'codex',
            cwd: workspace,
            title: 'Setup Agent',
            background: false,
            parentAgentId: null,
            metadata: {},
          },
          paseo: mockPaseo,
          signal: toolAc.signal,
        },
      );
      for (let i = 0; i < 40 && !button('以明文编辑多行内容'); i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 20));
        });
      }
      assert.equal(renderer.root.findAllByType(mockUi.TextInput).length, 0);
      assert.ok(button('安全写入').props.disabled);
      await press('以明文编辑多行内容');
      const editor = renderer.root.findByType(mockUi.TextInput);
      assert.ok(editor.props.multiline);
      await act(async () => {
        editor.props.onChangeText('test\ndata');
        editor.props.onBlur();
      });
      assert.equal(renderer.root.findAllByType(mockUi.TextInput).length, 0);
      assert.ok(!button('安全写入').props.disabled);
      await act(async () => renderer.root.findByType(ModalStub).props.onOpenChange(false));
      await act(async () => renderer.root.findByType(mockUi.SidebarRow).props.onPress());
      assert.ok(button('安全写入').props.disabled);
      await press('拒绝');
      assert.equal((await second).structuredContent.status, 'cancelled');
      assert.equal(toasts.at(-1).msg, '已拒绝请求');
      assert.equal(registered.pills.size, 0);

      // Verify compact mobile layout avoids Yoga column flex:1 collapse and stacks footer/header cleanly
      const TimelineComp = registered.timelineRenderers[0].Component;
      const PromptScreenComp = registered.screens[0].Component;
      const compactLayout = { compact: true, platform: 'ios' };

      let compactTimelineRenderer;
      await act(async () => {
        compactTimelineRenderer = TestRenderer.create(
          React.createElement(TimelineComp, {
            agentId: 'agent-1',
            theme,
            host,
            layout: compactLayout,
            timestamp: new Date(),
            item: {
              type: 'plugin',
              kind: 'secure-write',
              version: 1,
              data: {
                requestId: 'req-mobile',
                status: 'pending',
                displayPath: 'packages/api/config/.env.production.local',
                mode: 'dotenv',
                targetKeys: ['API_KEY'],
              },
            },
          }),
        );
      });
      assert.deepEqual(
        compactTimelineRenderer.root
          .findAllByType(mockRN.Pressable)
          .map((b) => b.props.accessibilityLabel),
        ['写入项'],
        'A stale timeline item only allows inspecting the targets',
      );
      const columnRows = compactTimelineRenderer.root
        .findAllByType(mockRN.View)
        .filter((v) => v.props.style?.flexDirection === 'column');
      assert.ok(columnRows.length >= 1, 'Compact timeline card should stack vertically');
      for (const colRow of columnRows) {
        for (const child of colRow.children) {
          if (typeof child === 'object' && child?.props?.style) {
            assert.notEqual(
              child.props.style.flex,
              1,
              'Direct child of an auto-height column container must not use flex:1 (collapses in RN Yoga)',
            );
          }
        }
      }
      await act(async () => {
        compactTimelineRenderer.unmount();
      });

      let compactScreenRenderer;
      await act(async () => {
        compactScreenRenderer = TestRenderer.create(
          React.createElement(PromptScreenComp, {
            theme,
            host,
            layout: compactLayout,
            params: {},
          }),
        );
      });
      const screenScroll = compactScreenRenderer.root.findByType(mockUi.ScrollView);
      assert.equal(screenScroll.props.keyboardShouldPersistTaps, 'handled');
      await act(async () => {
        compactScreenRenderer.unmount();
      });
    } finally {
      if (renderer) {
        await act(async () => {
          renderer.unmount();
        });
      }
      clientCleanup?.();
      serverCleanup?.();
      i18n?.dispose();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
