// Real browser/decoder/WebGL checks with the actual React Native Web panel.
// The file handle, HtmlFrame, and translation context are fixtures, not a running Paseo connection.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, writeFile, copyFile, open } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = resolve(root, 'plugins/media-preview');
const require = createRequire(join(plugin, 'package.json'));
const { chromium } = require('playwright');
const output = await mkdtemp(join(tmpdir(), 'media-preview-qa-'));

function ffmpeg(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    encoding: 'utf8',
  });
  if (r.error || r.status !== 0) throw new Error(r.error?.message ?? r.stderr);
}
ffmpeg([
  '-f',
  'lavfi',
  '-i',
  'testsrc2=size=640x360:rate=24',
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=440:sample_rate=44100',
  '-t',
  '15',
  '-c:v',
  'libx264',
  '-pix_fmt',
  'yuv420p',
  '-c:a',
  'aac',
  '-movflags',
  '+faststart',
  join(output, 'sample.mp4'),
]);
ffmpeg([
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=440:sample_rate=44100',
  '-t',
  '15',
  join(output, 'sample.wav'),
]);
ffmpeg(['-i', join(output, 'sample.wav'), join(output, 'sample.mp3')]);
ffmpeg([
  '-i',
  join(output, 'sample.mp4'),
  '-c:v',
  'libvpx-vp9',
  '-c:a',
  'libopus',
  join(output, 'sample.webm'),
]);
await writeFile(join(output, 'broken.mp4'), 'This is not a valid video');

// Generate real 3D model fixtures: cube GLB (with embedded PNG), cube STL, OBJ, PLY, broken GLB, external glTF.
function makeCubeGeometry() {
  const p = [
    // front (+z)
    -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
    // back (-z)
    1, -1, -1, -1, -1, -1, -1, 1, -1, 1, 1, -1,
    // top (+y)
    -1, 1, 1, 1, 1, 1, 1, 1, -1, -1, 1, -1,
    // bottom (-y)
    -1, -1, -1, 1, -1, -1, 1, -1, 1, -1, -1, 1,
    // right (+x)
    1, -1, 1, 1, -1, -1, 1, 1, -1, 1, 1, 1,
    // left (-x)
    -1, -1, -1, -1, -1, 1, -1, 1, 1, -1, 1, -1,
  ];
  const uv = [
    0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0,
    0, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0,
  ];
  const idx = [];
  for (let f = 0; f < 6; f++) {
    const b = f * 4;
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  return {
    positions: new Float32Array(p),
    uvs: new Float32Array(uv),
    indices: new Uint16Array(idx),
  };
}

// 1x1 coral-blue checkerboard-ish valid PNG (1x1 RGBA) generated cleanly via ffmpeg so it's a 100% real PNG!
ffmpeg([
  '-f',
  'lavfi',
  '-i',
  'testsrc2=size=64x64:rate=1',
  '-frames:v',
  '1',
  join(output, 'tex.png'),
]);
const pngBytes = await readFile(join(output, 'tex.png'));

function makeSampleGlb() {
  const { positions, uvs, indices } = makeCubeGeometry();
  const posB = new Uint8Array(positions.buffer);
  const uvB = new Uint8Array(uvs.buffer);
  const idxB = new Uint8Array(indices.buffer);
  const pad4 = (n) => (4 - (n % 4)) % 4;
  const offPos = 0;
  const offUv = offPos + posB.length + pad4(posB.length);
  const offIdx = offUv + uvB.length + pad4(uvB.length);
  const offPng = offIdx + idxB.length + pad4(idxB.length);
  const binLen = offPng + pngBytes.length;
  const bin = new Uint8Array(binLen + pad4(binLen));
  bin.set(posB, offPos);
  bin.set(uvB, offUv);
  bin.set(idxB, offIdx);
  bin.set(pngBytes, offPng);

  const doc = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0.15,
          roughnessFactor: 0.45,
          baseColorTexture: { index: 0 },
        },
      },
    ],
    textures: [{ source: 0 }],
    images: [{ bufferView: 3, mimeType: 'image/png' }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: positions.length / 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: uvs.length / 2, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: indices.length, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: offPos, byteLength: posB.length },
      { buffer: 0, byteOffset: offUv, byteLength: uvB.length },
      { buffer: 0, byteOffset: offIdx, byteLength: idxB.length },
      { buffer: 0, byteOffset: offPng, byteLength: pngBytes.length },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  const rawJson = Buffer.from(JSON.stringify(doc), 'utf8');
  const jsonLen = rawJson.length + pad4(rawJson.length);
  const total = 12 + 8 + jsonLen + 8 + bin.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonLen, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  rawJson.copy(out, 20);
  for (let i = rawJson.length; i < jsonLen; i++) out[20 + i] = 0x20;
  const bOff = 20 + jsonLen;
  out.writeUInt32LE(bin.length, bOff);
  out.writeUInt32LE(0x004e4942, bOff + 4);
  Buffer.from(bin).copy(out, bOff + 8);
  return out;
}

function makeSampleStl() {
  const { positions, indices } = makeCubeGeometry();
  const tris = indices.length / 3;
  const out = Buffer.alloc(84 + tris * 50);
  out.write('cube stl fixture', 0);
  out.writeUInt32LE(tris, 80);
  for (let t = 0; t < tris; t++) {
    const off = 84 + t * 50;
    for (let k = 0; k < 3; k++) {
      const vi = indices[t * 3 + k];
      out.writeFloatLE(positions[vi * 3], off + 12 + k * 12);
      out.writeFloatLE(positions[vi * 3 + 1], off + 16 + k * 12);
      out.writeFloatLE(positions[vi * 3 + 2], off + 20 + k * 12);
    }
  }
  return out;
}

await writeFile(join(output, 'sample.glb'), makeSampleGlb());
await writeFile(join(output, 'sample.stl'), makeSampleStl());
await writeFile(
  join(output, 'sample.obj'),
  [
    'v -1 -1 0 240 80 80',
    'v 1 -1 0 80 220 120',
    'v 1 1 0 80 140 250',
    'v -1 1 0 245 200 70',
    'v 0 0 1.4 255 255 255',
    'f 1 2 5',
    'f 2 3 5',
    'f 3 4 5',
    'f 4 1 5',
    'f 1 4 3 2',
  ].join('\n'),
);
await writeFile(
  join(output, 'sample.ply'),
  [
    'ply',
    'format ascii 1.0',
    'element vertex 4',
    'property float x',
    'property float y',
    'property float z',
    'property uchar red',
    'property uchar green',
    'property uchar blue',
    'end_header',
    '0 0 0 255 0 0',
    '1 0 0 0 255 0',
    '0 1 0 0 128 255',
    '0 0 1 255 220 0',
  ].join('\n'),
);
await writeFile(join(output, 'broken.glb'), 'not a real glb');
await writeFile(
  join(output, 'external.gltf'),
  JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'missing.bin', byteLength: 16 }] }),
);

// A valid MP4 with a trailing ISO BMFF free box exercises a real transfer above
// the old limit without spending time encoding a long video.
const largeBytes = 96 * 1024 * 1024;
await copyFile(join(output, 'sample.mp4'), join(output, 'large.mp4'));
const largeFile = await open(join(output, 'large.mp4'), 'r+');
try {
  const { size } = await largeFile.stat();
  const header = Buffer.alloc(8);
  header.writeUInt32BE(largeBytes - size);
  header.write('free', 4);
  await largeFile.write(header, 0, 8, size);
  await largeFile.truncate(largeBytes);
} finally {
  await largeFile.close();
}

const fixtures = [
  'sample.mp4',
  'sample.wav',
  'sample.mp3',
  'sample.webm',
  'broken.mp4',
  'large.mp4',
  'sample.glb',
  'sample.stl',
  'sample.obj',
  'sample.ply',
  'broken.glb',
  'external.gltf',
];

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { MediaPanel } from './client/panel';
import { Platform } from 'react-native';
const query = new URLSearchParams(location.search);
if (query.has('native')) Platform.OS = query.get('native');
let listeners = new Set(), urls = [], readCount = 0, chunkReadCount = 0;
window.__qaRecordChunkRead = () => { chunkReadCount++; };
const initialName = query.get('file') || 'sample.mp4';
const file = {
  path: '/fixtures/' + initialName,
  name: initialName,
  extension: initialName.split('.').pop(),
  size: 1000,
  async url() {
    readCount++;
    if (file.size > 16 * 1024 * 1024) {
      throw new Error("Error invoking remote method 'paseo:invoke': Error: Cannot create a string longer than 0x1fffffe8 characters");
    }
    const data = await (await fetch('/fixture/' + file.name)).arrayBuffer();
    const url = URL.createObjectURL(new Blob([data], { type: 'application/octet-stream' }));
    urls.push(url);
    return url;
  },
  async readBytes() {
    readCount++;
    const data = await (await fetch('/fixture/' + file.name)).arrayBuffer();
    return new Uint8Array(data);
  },
  watch(cb) { listeners.add(cb); return () => listeners.delete(cb); }
};
const root = createRoot(document.getElementById('root'));
let dark = true;
function render() {
  root.render(
    <MediaPanel
      file={file}
      params={{ path: file.path }}
      revision={0}
      workspaceId="fixture"
      tab={{ id: 'tab-1', setModified(){}, setTitle(){}, setState(){}, state:null }}
      host={{ id:'fixture', label:'Fixture' }}
      layout={{ compact: innerWidth < 600, platform: Platform.OS }}
      theme={{
        colors: {
          surface0: dark ? '#17191c' : '#ffffff',
          surface1: dark ? '#202328' : '#f5f5f5',
          surface2: dark ? '#2b3036' : '#eeeeee',
          foreground: dark ? '#f4f4f5' : '#18181b',
          foregroundMuted: dark ? '#a1a1aa' : '#63636b',
          accent: '#2563eb',
          accentForeground: '#ffffff',
          statusDanger: '#e5484d',
        }
      }}
    />
  );
}
window.qa = {
  file,
  reads: () => readCount,
  chunkReads: () => chunkReadCount,
  theme(value) { dark = value; render(); },
  change(name, size = 1000) {
    file.name = name;
    file.path = '/fixtures/' + name;
    file.extension = name.split('.').pop();
    file.size = size;
    listeners.forEach(cb => cb({ type: 'changed' }));
  },
  deleted() { listeners.forEach(cb => cb({ type: 'deleted' })); },
  unmount() { root.unmount(); urls.forEach(url => URL.revokeObjectURL(url)); }
};
render();
`;

// Exact Paseo HtmlFrame CSP from packages/app/src/file-panels/html-preview-csp.ts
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
const CSP = ${JSON.stringify(PASEO_HTML_FRAME_CSP)};
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MockHtmlFrame = forwardRef(function MockHtmlFrame(props, ref) {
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
        onErrorRef.current?.({ type: 'message', message: 'message is larger than 4 MB' });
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
    style: { border: 0, width: '100%', height: '100%', flex: 1, display: 'block' }
  });
});

const hasFrame = new URLSearchParams(location.search).get('htmlFrame') === '1';
export const HtmlFrame = hasFrame ? MockHtmlFrame : undefined;
`;

const result = await build({
  stdin: { contents: entry, loader: 'tsx', resolveDir: plugin },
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
      name: 'fixture-context',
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
          contents: `
            import { useCallback } from 'react';
            export const defineTranslations = x => ({ ...x, message: key => key });
            export const useTranslation = x => ({
              locale: "zh-CN",
              t: (key, args = {}) => Object.entries(args).reduce((s, [k, v]) => s.replace("{{" + k + "}}", String(v)), x.resources["zh-CN"][key])
            });
            export function useRpc(contract) {
              return useCallback(async (input) => {
                if (contract.name === 'media.stat') {
                  const res = await fetch('/rpc/stat?path=' + encodeURIComponent(input.path));
                  if (!res.ok) throw new Error('stat failed: ' + res.status);
                  return await res.json();
                }
                if (contract.name === 'media.read_chunk') {
                  window.__qaRecordChunkRead?.();
                  const qs = new URLSearchParams({
                    path: input.path,
                    offset: String(input.offset),
                    length: String(input.length),
                  });
                  const res = await fetch('/rpc/chunk?' + qs.toString());
                  if (!res.ok) throw new Error('chunk failed: ' + res.status);
                  return new Uint8Array(await res.arrayBuffer());
                }
                throw new Error('Unknown plugin RPC method: ' + contract.name);
              }, [contract]);
            }
          `,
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
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    if (pathname === '/app.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end(result.outputFiles[0].contents);
    } else if (pathname === '/rpc/stat') {
      const name = (parsedUrl.searchParams.get('path') || '').replace(/^\/fixtures\//, '');
      if (!fixtures.includes(name)) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status: 'deleted' }));
        return;
      }
      const fh = await open(join(output, name), 'r');
      try {
        const info = await fh.stat();
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            status: info.size === 0 ? 'empty' : 'ok',
            size: info.size,
            version: `${info.size}:${info.mtimeMs}`,
          }),
        );
      } finally {
        await fh.close();
      }
    } else if (pathname === '/rpc/chunk') {
      const name = (parsedUrl.searchParams.get('path') || '').replace(/^\/fixtures\//, '');
      const offset = Number(parsedUrl.searchParams.get('offset') || '0');
      const length = Number(parsedUrl.searchParams.get('length') || '0');
      if (!fixtures.includes(name) || !Number.isFinite(offset) || !Number.isFinite(length)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const fh = await open(join(output, name), 'r');
      try {
        const info = await fh.stat();
        const readLen = Math.max(0, Math.min(length, info.size - offset));
        const buf = Buffer.allocUnsafe(readLen);
        let total = 0;
        while (total < readLen) {
          const { bytesRead } = await fh.read(buf, total, readLen - total, offset + total);
          if (bytesRead <= 0) break;
          total += bytesRead;
        }
        res.setHeader('content-type', 'application/octet-stream');
        res.end(buf.subarray(0, total));
      } finally {
        await fh.close();
      }
    } else if (pathname.startsWith('/fixture/')) {
      const name = pathname.slice('/fixture/'.length);
      if (!fixtures.includes(name)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.end(await readFile(join(output, name)));
    } else {
      res.setHeader('content-type', 'text/html');
      res.end(
        '<html><meta charset="utf-8"><style>html,body,#root{margin:0;width:100%;height:100%;display:flex;flex-direction:column}</style><div id="root"></div><script src="/app.js"></script></html>',
      );
    }
  } catch {
    res.writeHead(500);
    res.end();
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({
  channel: process.env.MEDIA_TEST_BROWSER ?? 'chrome',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
const url = `http://127.0.0.1:${server.address().port}`;
const ready = () =>
  page.waitForFunction(() => {
    const m = document.querySelector('video,audio');
    return m && m.readyState >= 2;
  });

try {
  // 1. Existing Video & Audio checks (clean player surface without bottom control bar clutter)
  await page.goto(url);
  await ready();
  assert.equal((await page.locator('body').innerText()).includes('·'), false);
  assert.equal(await page.locator('[role="button"]').count(), 0);
  assert.equal(await page.locator('video').evaluate((m) => m.paused), true);
  await page.locator('video').evaluate(async (m) => {
    m.muted = true;
    await m.play();
  });
  await page.waitForFunction(() => document.querySelector('video').currentTime > 0.2);
  await page.locator('video').evaluate((m) => m.pause());

  // 1b. Keyboard shortcuts for video (play/pause, seek, volume, mute, speed, loop, 0-9, frame-step, input guard)
  await page.locator('video').evaluate((m) => {
    m.muted = true;
    m.loop = false;
    m.currentTime = 0;
  });
  await page.locator('video').focus();
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.querySelector('video').paused === false);
  await page.keyboard.press('k');
  await page.waitForFunction(() => document.querySelector('video').paused === true);

  await page.keyboard.press('ArrowRight');
  assert.ok(await page.locator('video').evaluate((m) => m.currentTime >= 4.5));
  await page.keyboard.press('ArrowLeft');
  assert.ok(await page.locator('video').evaluate((m) => m.currentTime < 1));
  await page.keyboard.press('l');
  assert.ok(await page.locator('video').evaluate((m) => m.currentTime >= 9.5));
  await page.keyboard.press('j');
  assert.ok(await page.locator('video').evaluate((m) => m.currentTime < 1));
  await page.keyboard.press('5');
  assert.ok(
    await page.locator('video').evaluate((m) => Math.abs(m.currentTime - m.duration * 0.5) < 0.6),
  );
  const beforeFrame = await page.locator('video').evaluate((m) => m.currentTime);
  await page.keyboard.press('.');
  const afterNextFrame = await page.locator('video').evaluate((m) => m.currentTime);
  assert.ok(afterNextFrame > beforeFrame);
  await page.keyboard.press(',');
  assert.ok((await page.locator('video').evaluate((m) => m.currentTime)) < afterNextFrame);

  // Volume & Mute shortcuts
  await page.locator('video').evaluate((m) => {
    m.muted = false;
    m.volume = 0.5;
  });
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.locator('video').evaluate((m) => Math.round(m.volume * 100)), 55);
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.locator('video').evaluate((m) => Math.round(m.volume * 100)), 50);
  await page.keyboard.press('m');
  assert.equal(await page.locator('video').evaluate((m) => m.muted), true);
  await page.keyboard.press('m');
  assert.equal(await page.locator('video').evaluate((m) => m.muted), false);

  // Speed & Loop shortcuts
  await page.keyboard.press(']');
  assert.equal(await page.locator('video').evaluate((m) => m.playbackRate), 1.25);
  await page.keyboard.press(']');
  assert.equal(await page.locator('video').evaluate((m) => m.playbackRate), 1.5);
  await page.keyboard.press('[');
  assert.equal(await page.locator('video').evaluate((m) => m.playbackRate), 1.25);
  await page.keyboard.press('Backspace');
  assert.equal(await page.locator('video').evaluate((m) => m.playbackRate), 1);
  await page.keyboard.press('r');
  assert.equal(await page.locator('video').evaluate((m) => m.loop), true);

  // Editable input guard: typing into an input must NOT trigger media playback shortcuts
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.id = 'qa-temp-input';
    document.body.appendChild(input);
    input.focus();
  });
  await page.keyboard.press('k');
  assert.equal(await page.locator('video').evaluate((m) => m.paused), true);
  await page.evaluate(() => document.getElementById('qa-temp-input')?.remove());

  await page.screenshot({ path: join(output, 'video-dark-wide.png') });

  await page.setViewportSize({ width: 375, height: 667 });
  await page.evaluate(() => qa.theme(false));
  await page.screenshot({ path: join(output, 'video-light-compact.png') });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

  for (const name of ['sample.wav', 'sample.mp3', 'sample.webm']) {
    await page.evaluate((name) => qa.change(name), name);
    await ready();
    const m = page.locator('video,audio');
    assert.equal(await m.evaluate((m) => m.paused), true);
    await m.evaluate(async (m) => {
      m.muted = true;
      await m.play();
    });
    await page.waitForFunction(() => document.querySelector('video,audio').currentTime > 0.2);
    await m.evaluate((m) => m.pause());
  }

  await page.evaluate(() => {
    window.oldMedia = document.querySelector('video');
    qa.deleted();
  });
  await page.getByRole('alert').filter({ hasText: '文件已被删除' }).waitFor();
  assert.equal(await page.evaluate(() => oldMedia.paused), true);

  await page.evaluate(() => qa.change('sample.mp4'));
  await ready();
  await page.evaluate(() => qa.change('broken.mp4'));
  await page.getByRole('alert').filter({ hasText: '无法播放这个媒体文件' }).waitFor();

  await page.evaluate(() => qa.change('sample.mp4'));
  await ready();
  const readsBeforeLarge = await page.evaluate(() => qa.reads());
  const chunksBeforeLarge = await page.evaluate(() => qa.chunkReads());
  await page.evaluate((size) => qa.change('large.mp4', size), largeBytes);
  await ready();
  assert.equal(await page.evaluate(() => qa.reads()), readsBeforeLarge);
  assert.ok((await page.evaluate(() => qa.chunkReads())) > chunksBeforeLarge);
  const reads = await page.evaluate(() => qa.reads());
  await page.evaluate(() => qa.change('sample.mp4', 1024 ** 3 + 1));
  await page.getByRole('alert').filter({ hasText: '1 GiB' }).waitFor();
  assert.equal(await page.evaluate(() => qa.reads()), reads);

  // 2. Desktop/Web 3D Model checks (GLB with embedded texture, STL, OBJ, PLY, error cases)
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.evaluate(() => qa.theme(true));
  for (const [name, expectedStat] of [
    ['sample.glb', '12 面'],
    ['sample.stl', '12 面'],
    ['sample.obj', '6 面'],
    ['sample.ply', '4 点'],
  ]) {
    await page.evaluate((name) => qa.change(name), name);
    await page.locator('[data-testid="model-canvas"]').waitFor();
    await page.getByText(expectedStat).waitFor();
    const box = await page.locator('[data-testid="model-canvas"]').boundingBox();
    assert.ok(box && box.width > 200 && box.height > 150);
    // Test pointer orbit + wheel zoom + toolbar controls
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 - 40);
    await page.mouse.up();
    await page.mouse.wheel(0, -120);
    await page.screenshot({ path: join(output, name + '-dark.png') });
  }

  // Test 3D toolbar toggles on GLB in dark & light themes
  await page.evaluate(() => qa.change('sample.glb'));
  await page.locator('[data-testid="model-canvas"]').waitFor();
  await page.getByRole('button', { name: '线框', exact: true }).click();
  await page.screenshot({ path: join(output, 'glb-wireframe.png') });
  await page.getByRole('button', { name: '网格', exact: true }).click();
  await page.getByRole('button', { name: '自动旋转', exact: true }).click();
  await page.getByRole('button', { name: '重置视角', exact: true }).click();
  await page.evaluate(() => qa.theme(false));
  await page.screenshot({ path: join(output, 'glb-light.png') });

  // Test 3D error states
  await page.evaluate(() => qa.change('broken.glb'));
  await page.getByRole('alert').filter({ hasText: '无法显示这个 3D 模型' }).waitFor();
  await page.evaluate(() => qa.change('external.gltf'));
  await page.getByText('.bin').waitFor();

  // Test 3D size guard (128 MiB on desktop/web)
  const readsBeforeModelLimit = await page.evaluate(() => qa.reads());
  await page.evaluate(() => qa.change('sample.glb', 128 * 1024 * 1024 + 1));
  await page.getByRole('alert').filter({ hasText: '128 MiB' }).waitFor();
  assert.equal(await page.evaluate(() => qa.reads()), readsBeforeModelLimit);

  // Test audio unmount pause
  await page.evaluate(() => qa.change('sample.wav'));
  await ready();
  await page.locator('audio').evaluate(async (m) => {
    window.oldMedia = m;
    m.muted = true;
    await m.play();
  });
  await page.evaluate(() => qa.unmount());
  assert.equal(await page.evaluate(() => oldMedia.paused), true);

  // 3. Mobile WITHOUT HtmlFrame (Paseo <= 0.19.3): clear availability message, zero reads
  for (const platform of ['ios', 'android']) {
    await page.goto(url + '?native=' + platform + '&file=sample.glb');
    await page.getByRole('alert').filter({ hasText: '手机端' }).waitFor();
    assert.equal(await page.evaluate(() => qa.reads()), 0);
    assert.equal(await page.locator('audio,video,canvas,iframe').count(), 0);
  }

  // 4. Mobile WITH HtmlFrame (Paseo main PR #11943, exact CSP + sandbox + 4MB message limit)
  await page.setViewportSize({ width: 390, height: 844 });
  for (const platform of ['ios', 'android']) {
    // 4a. 3D GLB inside sandboxed HtmlFrame
    await page.goto(url + '?native=' + platform + '&htmlFrame=1&file=sample.glb');
    const modelFrame = page.frameLocator('[data-testid="model-html-frame"]');
    await modelFrame.locator('canvas').waitFor();
    await page.getByText('12 面').waitFor();
    await page.getByRole('button', { name: '重置视角', exact: true }).waitFor();
    // Ensure toolbar buttons become enabled once frame reports model-ready
    await page.waitForFunction(() => {
      const btn = Array.from(document.querySelectorAll('[role="button"]')).find(
        (el) => el.getAttribute('aria-label') === '重置视角',
      );
      return btn && btn.getAttribute('aria-disabled') !== 'true';
    });
    await page.screenshot({ path: join(output, `mobile-${platform}-glb.png`) });

    // 4b. MP4 Video inside sandboxed HtmlFrame
    await page.goto(url + '?native=' + platform + '&htmlFrame=1&file=sample.mp4');
    const mediaFrame = page.frameLocator('[data-testid="media-html-frame"]');
    await mediaFrame.locator('video').waitFor();
    await mediaFrame
      .locator('video')
      .evaluate(
        (m) =>
          m.readyState >= 1 ||
          new Promise((r) => m.addEventListener('loadedmetadata', r, { once: true })),
      );
    await page.screenshot({ path: join(output, `mobile-${platform}-mp4.png`) });
  }

  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify(
      {
        result: 'passed',
        browser: await browser.version(),
        output,
        checks: [
          'MP4/H.264/AAC',
          'WebM/VP9/Opus',
          'PCM WAV',
          'MP3',
          'no autoplay',
          'seek/speed/loop',
          'video & audio keyboard shortcuts + input focus guard',
          'dark/light & 375px layout',
          'delete/recreate & decode error',
          '1 GiB media & 128 MiB 3D size guards',
          '96 MiB MP4 transfer and playback',
          'GLB (embedded PNG texture) WebGL render',
          'STL/OBJ/PLY WebGL render + orbit/zoom/wireframe/grid/reset',
          'corrupted GLB & external .bin glTF error reporting',
          'unmount pauses audio',
          'native <=0.19.3 fallback without reads',
          'native iOS & Android HtmlFrame 3D GLB + MP4 under exact Paseo CSP',
        ],
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}
