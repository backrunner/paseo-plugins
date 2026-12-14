import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extractSvg,
  normalizeLatex,
  normalizeVisualContent,
  sanitizeSvg,
  unwrapCodeFence,
} from './normalize';

test('unwrapCodeFence removes markdown fences while keeping raw input intact', () => {
  assert.equal(
    unwrapCodeFence('```mermaid\nflowchart LR\n  A --> B\n```'),
    'flowchart LR\n  A --> B',
  );
  assert.equal(unwrapCodeFence('~~~svg\n<svg></svg>\n~~~'), '<svg></svg>');
  assert.equal(unwrapCodeFence('  graph TD\n  A-->B  '), 'graph TD\n  A-->B');
});

test('normalizeLatex unwraps fences and math delimiters cleanly', () => {
  assert.equal(normalizeLatex('$$E = mc^2$$'), 'E = mc^2');
  assert.equal(
    normalizeLatex('\\[\\int_0^1 x^2 dx = \\frac{1}{3}\\]'),
    '\\int_0^1 x^2 dx = \\frac{1}{3}',
  );
  assert.equal(normalizeLatex('\\(a^2 + b^2 = c^2\\)'), 'a^2 + b^2 = c^2');
  assert.equal(normalizeLatex('```latex\n$$\\sum_{i=1}^n i$$\n```'), '\\sum_{i=1}^n i');
  assert.equal(normalizeLatex('$\\alpha + \\beta$'), '\\alpha + \\beta');
});

test('extractSvg strips xml prolog, doctype, and surrounding commentary', () => {
  const input =
    'Here is the SVG:\n<?xml version="1.0"?><!DOCTYPE svg><svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>\nDone.';
  assert.equal(extractSvg(input), '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>');
  assert.equal(extractSvg('no svg here'), null);
});

test('sanitizeSvg strips scripts, event handlers, javascript URLs, foreignObject, and external CSS URLs', () => {
  const malicious = `
    <svg viewBox="0 0 100 100" onload="alert(1)" onclick='evil()'>
      <style>@import url(https://evil.test/x.css); .a { fill: url(#grad1); background: url(https://evil.test/bg.png); }</style>
      <defs><linearGradient id="grad1"><stop offset="0%" stop-color="#f00"/></linearGradient></defs>
      <script>alert("xss")</script>
      <scr<script>ipt>alert(2)</scr</script>ipt>
      <foreignObject width="50" height="50"><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>
      <a xlink:href="javascript:alert(3)" href="https://evil.test"><rect width="10" height="10" onmouseover=alert(4) /></a>
      <use href="#grad1" />
      <image href="data:image/png;base64,iVBORw0KGgo=" />
      <image href="data:image/svg+xml;base64,PHN2Zz4=" />
      <animate attributeName="href" to="javascript:alert(5)" />
      <!-- hidden comment -->
    </svg>
  `;
  const clean = sanitizeSvg(malicious);
  assert.equal(/<script/i.test(clean), false);
  assert.equal(/foreignObject/i.test(clean), false);
  assert.equal(/on(load|click|mouseover)/i.test(clean), false);
  assert.equal(/javascript:/i.test(clean), false);
  assert.equal(/https:\/\/evil\.test/i.test(clean), false);
  assert.equal(/@import/i.test(clean), false);
  assert.equal(/data:image\/svg\+xml/i.test(clean), false);
  assert.equal(/<!--/.test(clean), false);
  // Safe internal fragment references and safe PNG data URI remain intact.
  assert.equal(clean.includes('url(#grad1)'), true);
  assert.equal(clean.includes('href="#grad1"'), true);
  assert.equal(clean.includes('data:image/png;base64,iVBORw0KGgo='), true);
});

test('normalizeVisualContent validates empty and invalid SVG inputs', () => {
  assert.throws(() => normalizeVisualContent('svg', 'not an svg'), /Invalid SVG/);
  assert.throws(() => normalizeVisualContent('mermaid', '   '), /Empty mermaid/);
  const ok = normalizeVisualContent(
    'infographic',
    '```infographic\ninfographic list-row-simple-horizontal-arrow\n```',
  );
  assert.equal(ok.content, 'infographic list-row-simple-horizontal-arrow');
  assert.ok(ok.byteLength > 0);
});
