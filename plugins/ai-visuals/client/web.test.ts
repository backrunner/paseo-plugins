import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderVisualToolTransformer } from './transformer';
import { buildVisualFrameHtml } from './web';

test('buildVisualFrameHtml embeds theme metadata, color-scheme, title, and offline icon loader', () => {
  const html = buildVisualFrameHtml(
    {
      colorScheme: 'dark',
      surface0: '#17191c',
      surface1: '#202328',
      surface2: '#2b3036',
      border: '#323842',
      foreground: '#f4f4f5',
      foregroundMuted: '#a1a1aa',
      accent: '#2563eb',
    },
    'Architecture <A & B>',
  );
  assert.ok(html.includes('<meta name="color-scheme" content="dark">'));
  assert.ok(html.includes('<title>Architecture &lt;A &amp; B&gt;</title>'));
  assert.ok(html.includes('registerResourceLoader'));
  assert.ok(html.includes('parseAndSanitizeSvg'));
});

test('renderVisualToolTransformer hides completed render_visual calls that appended to timeline', () => {
  const hidden = renderVisualToolTransformer.transform({
    phase: 'complete',
    item: {
      type: 'tool_call',
      callId: 'c1',
      name: 'mcp__paseo__render_visual',
      mcp: { server: 'paseo', tool: 'render_visual' },
      status: 'completed',
      error: null,
      detail: {
        type: 'unknown',
        input: { format: 'mermaid', content: 'graph TD\nA-->B' },
        output: { structuredContent: { renderedInTimeline: true } },
      },
    },
  });
  assert.deepEqual(hidden, { items: [] });

  const running = renderVisualToolTransformer.transform({
    phase: 'streaming',
    item: {
      type: 'tool_call',
      callId: 'c2',
      name: 'render_visual',
      status: 'running',
      error: null,
      detail: { type: 'unknown', input: {}, output: null },
    },
  });
  assert.equal(running, undefined);

  const failed = renderVisualToolTransformer.transform({
    phase: 'complete',
    item: {
      type: 'tool_call',
      callId: 'c3',
      name: 'render_visual',
      status: 'failed',
      error: 'LaTeX parse error',
      detail: { type: 'unknown', input: {}, output: null },
    },
  });
  assert.equal(failed, undefined);
});
