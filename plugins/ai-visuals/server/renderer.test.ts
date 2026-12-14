import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TIMELINE_KIND, type VisualTimelineData } from '../shared/contracts';
import { executeRenderVisual } from './renderer';
import { getRuntimeBytes } from './runtimes';
import { VisualStore } from './store';

test('executeRenderVisual renders LaTeX with KaTeX on server and reports parse errors to the agent', async () => {
  const appended: Array<{ id: string; kind: string; data: VisualTimelineData }> = [];
  const store = new VisualStore({ dir: null });

  const ok = await executeRenderVisual(
    { format: 'latex', content: '$$\\frac{a}{b} = c$$', title: 'Fraction' },
    {
      agentId: 'agent-1',
      timeline: {
        async append(item) {
          appended.push({ id: item.id, kind: item.kind, data: item.data });
        },
      },
      store,
      createId: () => 'id-latex-1',
    },
  );
  assert.equal(ok.isError, undefined);
  assert.equal(appended.length, 1);
  assert.equal(appended[0]?.kind, TIMELINE_KIND);
  assert.equal(appended[0]?.data.content, '\\frac{a}{b} = c');
  assert.ok(appended[0]?.data.renderedHtml?.includes('katex'));

  const bad = await executeRenderVisual(
    { format: 'latex', content: '\\frac{a}' },
    { agentId: 'agent-1', store, createId: () => 'id-latex-2' },
  );
  assert.equal(bad.isError, true);
  assert.match(bad.text, /LaTeX parse error/);
});

test('executeRenderVisual sanitizes SVG and offloads large payloads (>44 KiB) to store', async () => {
  const appended: VisualTimelineData[] = [];
  const store = new VisualStore({ dir: null });

  const largePaths = '<rect x="0" y="0" width="10" height="10" />'.repeat(1600);
  const bigSvg = `<svg viewBox="0 0 100 100" onload="alert(1)">${largePaths}</svg>`;

  const res = await executeRenderVisual(
    { format: 'svg', content: bigSvg, title: 'Large Graphic' },
    {
      agentId: 'agent-1',
      timeline: {
        async append(item) {
          appended.push(item.data);
        },
      },
      store,
      createId: () => 'id-big-svg',
    },
  );

  assert.equal(res.isError, undefined);
  assert.equal(appended.length, 1);
  assert.equal(appended[0]?.external, true);
  assert.equal(appended[0]?.content, undefined);

  const stored = await store.get('id-big-svg');
  assert.ok(stored);
  assert.equal(stored.content.includes('onload'), false);
  assert.ok(stored.content.startsWith('<svg'));
});

test('getRuntimeBytes serves both gzip and utf8 bundles for all engines', () => {
  for (const engine of ['katex-css', 'mermaid', 'infographic'] as const) {
    const gz = getRuntimeBytes(engine, 'gzip');
    const utf8 = getRuntimeBytes(engine, 'utf8');
    assert.ok(gz.byteLength > 10_000, `${engine} gzip should be non-trivial`);
    assert.ok(utf8.byteLength > gz.byteLength, `${engine} utf8 should be larger than gzip`);
  }
});
