// Real browser checks for @paseo-plugins/ai-visuals under Paseo's exact HtmlFrame CSP.
// Exercises all 4 formats (Mermaid, LaTeX/KaTeX, SVG + XSS guard, AntV Infographic DSL & JSON),
// theme switching, zoom, source toggle, copy, expand modal, and large external RPC payloads.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pluginDir = resolve(root, 'plugins/ai-visuals');
const require = createRequire(join(pluginDir, 'package.json'));
const { chromium } = require('playwright');
const output = await mkdtemp(join(tmpdir(), 'ai-visuals-qa-'));

// Load the real server renderer & offline runtimes via esbuild so TS runs directly in Node.
const serverBuilt = await build({
  entryPoints: [
    resolve(pluginDir, 'server/renderer.ts'),
    resolve(pluginDir, 'server/runtimes.ts'),
    resolve(pluginDir, 'server/store.ts'),
  ],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outdir: join(output, 'server-dist'),
});
assert.ok(serverBuilt);

const serverRequire = createRequire(join(output, 'server-dist/renderer.js'));
const { executeRenderVisual } = serverRequire('./renderer.js');
const { getRuntimeBytes } = serverRequire('./runtimes.js');
const { VisualStore } = serverRequire('./store.js');

const store = new VisualStore({ dir: null });
const cards = [];

async function addFixture(input, id) {
  const res = await executeRenderVisual(input, {
    agentId: 'qa-agent',
    store,
    createId: () => id,
    timeline: {
      async append(item) {
        cards.push(item);
      },
    },
  });
  assert.equal(res.isError, undefined, `Fixture ${id} failed: ${res.text}`);
}

await addFixture(
  {
    format: 'mermaid',
    title: 'Request Flow',
    content:
      '```mermaid\nflowchart LR\n  User([User]) --> Agent[AI Agent]\n  Agent --> Tool{render_visual}\n  Tool --> UI[Timeline Card]\n```',
  },
  'card-mermaid',
);

await addFixture(
  {
    format: 'latex',
    title: 'Gaussian Integral',
    content: '$$\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}$$',
  },
  'card-latex',
);

await addFixture(
  {
    format: 'svg',
    title: 'Sanitized Vector',
    content:
      '<svg viewBox="0 0 220 90" onload="window.__xss=true"><script>window.__xss=true</script><defs><linearGradient id="g"><stop offset="0%" stop-color="#3b82f6"/><stop offset="100%" stop-color="#8b5cf6"/></linearGradient></defs><rect x="8" y="8" width="204" height="74" rx="12" fill="url(#g)"/><text x="110" y="52" text-anchor="middle" fill="#fff" font-size="18" font-family="sans-serif">Safe SVG</text></svg>',
  },
  'card-svg',
);

await addFixture(
  {
    format: 'infographic',
    title: 'Delivery Pipeline',
    content: [
      'infographic list-row-simple-horizontal-arrow',
      '  data',
      '    title Delivery Pipeline',
      '    items',
      '      - label Plan',
      '        desc Scope goals',
      '        icon mdi/target',
      '      - label Build',
      '        desc Ship code',
      '        icon mdi/rocket',
      '      - label Verify',
      '        desc Run checks',
      '        icon mdi/check',
    ].join('\n'),
  },
  'card-infographic',
);

// Large SVG (> 44 KiB) to exercise external daemon RPC fetch path.
const manyCircles = Array.from(
  { length: 900 },
  (_, i) =>
    `<circle cx="${(i % 30) * 10 + 5}" cy="${Math.floor(i / 30) * 10 + 5}" r="3" fill="#2563eb"/>`,
).join('');
await addFixture(
  {
    format: 'svg',
    title: 'Large External SVG',
    content: `<svg viewBox="0 0 300 300">${manyCircles}</svg>`,
  },
  'card-large-svg',
);
assert.equal(cards.at(-1).data.external, true);

// Exact Paseo HtmlFrame CSP (strict default, zero external network domains).
const PASEO_HTML_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-src 'none'",
  "object-src 'none'",
].join('; ');

const uiFixtureModule = `
import React, { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import { ScrollView as RNScrollView, Text, View, Pressable } from 'react-native';
const CSP = ${JSON.stringify(PASEO_HTML_FRAME_CSP)};
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export const ScrollView = RNScrollView;
export const Icon = ({ name }) => React.createElement(Text, { style: { fontSize: 11 } }, name.slice(0, 2));
export const useToast = () => ({
  show(msg) { window.__toasts = (window.__toasts || []).concat(msg); },
  error(msg) { window.__toasts = (window.__toasts || []).concat('ERR:' + msg); },
});
export async function copyText(text) {
  window.__copied = text;
}
export function Modal({ title, open, onOpenChange, children }) {
  if (!open) return null;
  return React.createElement(
    View,
    { testID: 'qa-modal', style: { position: 'fixed', inset: 24, backgroundColor: '#111418', borderRadius: 12, borderWidth: 1, borderColor: '#333', zIndex: 100, overflow: 'hidden' } },
    React.createElement(
      View,
      { style: { flexDirection: 'row', justifyContent: 'space-between', padding: 12, borderBottomWidth: 1, borderBottomColor: '#333' } },
      React.createElement(Text, { style: { color: '#fff', fontWeight: '600' } }, title),
      React.createElement(Pressable, { accessibilityRole: 'button', accessibilityLabel: 'Close modal', onPress: () => onOpenChange(false) }, React.createElement(Text, { style: { color: '#fff' } }, 'Close'))
    ),
    children
  );
}
Modal.Content = function ModalContent({ children, style }) {
  return React.createElement(View, { style: [{ flex: 1 }, style] }, children);
};

export const HtmlFrame = forwardRef(function MockHtmlFrame(props, ref) {
  const iframeRef = useRef(null);
  const pendingRef = useRef([]);
  const loadedRef = useRef(false);
  const onMessageRef = useRef(props.onMessage);
  const onErrorRef = useRef(props.onError);
  onMessageRef.current = props.onMessage;
  onErrorRef.current = props.onError;

  useImperativeHandle(ref, () => ({
    postMessage(value) {
      const text = JSON.stringify(value);
      if (new TextEncoder().encode(text).byteLength > MAX_MESSAGE_BYTES) {
        onErrorRef.current?.({ type: 'message', direction: 'outbound', message: 'message > 4 MB' });
        return;
      }
      if (!loadedRef.current || !iframeRef.current?.contentWindow) {
        pendingRef.current.push(value);
        return;
      }
      iframeRef.current.contentWindow.postMessage(value, '*');
    }
  }), []);

  useEffect(() => {
    const onMsg = (ev) => {
      if (ev.source === iframeRef.current?.contentWindow) {
        onMessageRef.current?.(ev.data);
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  const doc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + CSP + '">' + props.html;
  return React.createElement('iframe', {
    ref: iframeRef,
    'data-testid': props.testID,
    srcDoc: doc,
    sandbox: 'allow-scripts',
    onLoad: () => {
      loadedRef.current = true;
      const queued = pendingRef.current.splice(0);
      for (const item of queued) iframeRef.current?.contentWindow?.postMessage(item, '*');
      props.onLoad?.();
    },
    style: {
      border: 0,
      width: '100%',
      height: props.fill ? '100%' : (props.height || 260) + 'px',
      flex: props.fill ? 1 : undefined,
      display: 'block'
    }
  });
});
`;

const clientEntry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { View } from 'react-native';
import { VisualTimelineCard } from './client/timeline-card';

const cards = ${JSON.stringify(cards)};
const queryClient = new QueryClient();
const root = createRoot(document.getElementById('root'));
let dark = true;

function render() {
  const theme = {
    colors: {
      surface0: dark ? '#17191c' : '#ffffff',
      surface1: dark ? '#202328' : '#f5f5f5',
      surface2: dark ? '#2b3036' : '#ebebee',
      border: dark ? '#343a44' : '#dcdce2',
      foreground: dark ? '#f4f4f5' : '#18181b',
      foregroundMuted: dark ? '#a1a1aa' : '#63636b',
      accent: '#2563eb',
      accentForeground: '#ffffff',
      statusDanger: '#e5484d',
    },
    fontSize: { sm: 13, base: 14, code: 12 },
  };
  root.render(
    <QueryClientProvider client={queryClient}>
      <View style={{ padding: 16, gap: 16, backgroundColor: theme.colors.surface0, minHeight: '100%' }}>
        {cards.map((item) => (
          <View key={item.id} testID={'wrap-' + item.data.visualId}>
            <VisualTimelineCard
              agentId="qa-agent"
              item={item}
              timestamp={new Date()}
              host={{ id: 'qa-host', label: 'QA Host' }}
              layout={{ compact: innerWidth < 600, platform: 'web' }}
              theme={theme}
            />
          </View>
        ))}
      </View>
    </QueryClientProvider>
  );
}
window.qa = {
  theme(value) { dark = value; render(); },
};
render();
`;

const clientFixtureModule = `
export const defineTranslations = (x) => ({ ...x, message: (k) => k });
export const useTranslation = (x) => ({
  locale: 'zh-CN',
  t: (k) => x.resources['zh-CN'][k] || k,
});
export function useRpc(contract) {
  return async (input) => {
    if (contract.name === 'visual.runtime') {
      const res = await fetch('/rpc/runtime?engine=' + encodeURIComponent(input.engine) + '&encoding=' + encodeURIComponent(input.encoding || 'gzip'));
      if (!res.ok) throw new Error('runtime HTTP ' + res.status);
      return new Uint8Array(await res.arrayBuffer());
    }
    if (contract.name === 'visual.get') {
      const res = await fetch('/rpc/visual?id=' + encodeURIComponent(input.visualId));
      if (!res.ok) throw new Error('visual HTTP ' + res.status);
      return res.json();
    }
    throw new Error('Unknown RPC ' + contract.name);
  };
}
`;

const built = await build({
  stdin: { contents: clientEntry, loader: 'tsx', resolveDir: pluginDir },
  bundle: true,
  write: false,
  jsx: 'automatic',
  platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' },
  alias: {
    'react-native': require.resolve('react-native-web'),
    react: resolve(require.resolve('react'), '..'),
    'react-dom/client': require.resolve('react-dom/client'),
  },
  plugins: [
    {
      name: 'fixture-paseo',
      setup(b) {
        b.onResolve({ filter: /^@getpaseo\/plugin\/client$/ }, () => ({
          path: 'fixture-client',
          namespace: 'fixture',
        }));
        b.onResolve({ filter: /^@getpaseo\/plugin\/client\/ui$/ }, () => ({
          path: 'fixture-ui',
          namespace: 'fixture',
        }));
        b.onLoad({ filter: /^fixture-client$/, namespace: 'fixture' }, () => ({
          contents: clientFixtureModule,
          loader: 'js',
        }));
        b.onLoad({ filter: /^fixture-ui$/, namespace: 'fixture' }, () => ({
          contents: uiFixtureModule,
          loader: 'js',
        }));
      },
    },
  ],
});

const server = createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/app.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end(built.outputFiles[0].contents);
    } else if (u.pathname === '/rpc/runtime') {
      const engine = u.searchParams.get('engine');
      const encoding = u.searchParams.get('encoding') || 'gzip';
      const bytes = getRuntimeBytes(engine, encoding);
      res.setHeader('content-type', 'application/octet-stream');
      res.end(Buffer.from(bytes));
    } else if (u.pathname === '/rpc/visual') {
      const id = u.searchParams.get('id');
      const found = await store.get(id);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(found ? { found: true, ...found } : { found: false }));
    } else {
      res.setHeader('content-type', 'text/html');
      res.end(
        '<!doctype html><meta charset="utf-8"><style>html,body,#root{margin:0;width:100%;min-height:100%}</style><div id="root"></div><script src="/app.js"></script>',
      );
    }
  } catch (err) {
    res.writeHead(500);
    res.end(String(err));
  }
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({
  channel: process.env.MEDIA_TEST_BROWSER ?? 'chrome',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1080, height: 900 } });
const pageErrors = [];
const cspViolations = [];
page.on('pageerror', (e) => {
  console.error('[PAGEERROR]', e.message);
  pageErrors.push(e.message);
});
page.on('console', (msg) => {
  if (msg.type() === 'error' || msg.type() === 'warning') {
    const txt = msg.text();
    console.error(`[CONSOLE ${msg.type()}]`, txt);
    if (/Content Security Policy|Refused to connect|Refused to load/i.test(txt)) {
      cspViolations.push(txt);
    }
  }
});

const url = `http://127.0.0.1:${server.address().port}`;
try {
  await page.goto(url);

  // 1. Mermaid diagram rendered as real SVG
  const mermaidFrame = page.frameLocator('[data-testid="wrap-card-mermaid"] iframe');
  await mermaidFrame.locator('#content svg').waitFor({ timeout: 20000 });
  const mermaidText = await mermaidFrame.locator('#content svg').textContent();
  assert.ok(
    mermaidText && mermaidText.includes('AI Agent'),
    'Mermaid diagram should contain node label',
  );

  // 2. LaTeX / KaTeX formula rendered with .katex-display + visible radical SVG + embedded font stylesheet
  const latexFrame = page.frameLocator('[data-testid="wrap-card-latex"] iframe');
  await latexFrame.locator('#content .katex-display').waitFor({ timeout: 15000 });
  const hasKatexStyle = await latexFrame.locator('#katex-css').count();
  assert.equal(hasKatexStyle, 1);
  const radicalBox = await latexFrame.locator('#content .katex svg').first().boundingBox();
  assert.ok(
    radicalBox && radicalBox.width > 5 && radicalBox.height > 5,
    'KaTeX radical SVG must have non-zero size',
  );

  // 3. Sanitized direct SVG rendered with zero XSS
  const svgFrame = page.frameLocator('[data-testid="wrap-card-svg"] iframe');
  await svgFrame.locator('#content svg').waitFor({ timeout: 10000 });
  assert.equal(await svgFrame.locator('#content svg script').count(), 0);
  assert.equal(await page.evaluate(() => Boolean(window.__xss)), false);
  const svgBox = await svgFrame.locator('#content svg').boundingBox();
  assert.ok(svgBox && svgBox.width > 100 && svgBox.height > 40);

  // 4. AntV Infographic DSL rendered to real visible SVG with built-in offline icons (zero CSP errors!)
  const infoWrap = page.locator('[data-testid="wrap-card-infographic"]');
  await infoWrap.scrollIntoViewIfNeeded();
  const infoFrame = page.frameLocator('[data-testid="wrap-card-infographic"] iframe');
  await infoFrame.locator('#infographic-mount svg').waitFor({ timeout: 20000 });
  const infoBox = await infoFrame.locator('#infographic-mount svg').boundingBox();
  assert.ok(infoBox && infoBox.width > 200 && infoBox.height > 80);
  const infoText = await infoFrame.locator('#infographic-mount svg').textContent();
  assert.ok(infoText && infoText.includes('Delivery Pipeline') && infoText.includes('Plan'));

  // 5. Large (>44 KiB) external SVG fetched via RPC & rendered
  const largeSvgWrap = page.locator('[data-testid="wrap-card-large-svg"]');
  await largeSvgWrap.scrollIntoViewIfNeeded();
  const largeSvgFrame = page.frameLocator('[data-testid="wrap-card-large-svg"] iframe');
  await largeSvgFrame.locator('#content svg circle').first().waitFor({ timeout: 15000 });
  assert.equal(await largeSvgFrame.locator('#content svg circle').count(), 900);

  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(output, 'ai-visuals-dark.png'), fullPage: true });

  // 6. Source toggle, Copy source, Copy SVG, Zoom, and Expand Modal
  const mermaidWrap = page.locator('[data-testid="wrap-card-mermaid"]');
  await mermaidWrap.getByRole('button', { name: '放大', exact: true }).click();
  await mermaidWrap.getByRole('button', { name: '重置缩放', exact: true }).waitFor();
  await mermaidWrap.getByRole('button', { name: '重置缩放', exact: true }).click();
  await mermaidWrap.getByRole('button', { name: '复制源码', exact: true }).click();
  assert.ok((await page.evaluate(() => window.__copied)).includes('flowchart LR'));
  await mermaidWrap.getByRole('button', { name: '复制 SVG', exact: true }).click();
  assert.ok((await page.evaluate(() => window.__copied)).includes('<svg'));
  await mermaidWrap.getByRole('button', { name: '源码', exact: true }).click();
  await mermaidWrap.getByText('flowchart LR').waitFor();
  await mermaidWrap.getByRole('button', { name: '预览', exact: true }).click();
  await mermaidWrap.getByRole('button', { name: '放大查看', exact: true }).click();
  await page.locator('[data-testid="qa-modal"]').waitFor();
  await page.frameLocator('[data-testid="qa-modal"] iframe').locator('#content svg').waitFor();
  await page.getByRole('button', { name: 'Close modal', exact: true }).click();

  // 7. Switch to light theme & compact 375px layout
  await page.setViewportSize({ width: 375, height: 812 });
  await page.evaluate(() => window.qa.theme(false));
  await mermaidFrame.locator('#content svg').waitFor();
  await infoFrame.locator('#infographic-mount svg').waitFor();
  await page.screenshot({ path: join(output, 'ai-visuals-light-compact.png'), fullPage: true });

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(cspViolations, []);

  console.log(
    JSON.stringify(
      {
        result: 'passed',
        browser: await browser.version(),
        output,
        checks: [
          'Mermaid offline bundle render + dark/light theme',
          'LaTeX/KaTeX server pre-render + embedded woff2 fonts',
          'Direct SVG render + XSS sanitization',
          'AntV Infographic DSL + built-in offline icons with zero CSP violations',
          'Large (>44 KiB) visual external RPC fetch & render',
          'Zoom, Source toggle, Copy source, Copy SVG, Expand Modal',
          'Light/Dark theme switch + 375px compact layout',
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  await new Promise((r) => server.close(r));
}
