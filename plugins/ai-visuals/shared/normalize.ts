import { MAX_VISUAL_CONTENT_BYTES, type VisualFormat } from './contracts';

const FENCE_RE = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/;
const TILDE_FENCE_RE = /^~~~[a-zA-Z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n~~~[ \t]*$/;

export function unwrapCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const backtick = trimmed.match(FENCE_RE);
  if (backtick?.[1] !== undefined) return backtick[1].trim();
  const tilde = trimmed.match(TILDE_FENCE_RE);
  if (tilde?.[1] !== undefined) return tilde[1].trim();
  return trimmed;
}

export function normalizeLatex(raw: string): string {
  let text = unwrapCodeFence(raw).trim();
  if (text.startsWith('$$') && text.endsWith('$$') && text.length > 4) {
    text = text.slice(2, -2).trim();
  } else if (text.startsWith('\\[') && text.endsWith('\\]') && text.length > 4) {
    text = text.slice(2, -2).trim();
  } else if (text.startsWith('\\(') && text.endsWith('\\)') && text.length > 4) {
    text = text.slice(2, -2).trim();
  } else if (
    text.startsWith('$') &&
    text.endsWith('$') &&
    !text.startsWith('$$') &&
    text.length > 2 &&
    !text.slice(1, -1).includes('$')
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

export function extractSvg(raw: string): string | null {
  const unwrapped = unwrapCodeFence(raw)
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .trim();
  const start = unwrapped.search(/<svg[\s>]/i);
  if (start < 0) return null;
  const end = unwrapped.toLowerCase().lastIndexOf('</svg>');
  if (end < start) return null;
  return unwrapped.slice(start, end + 6).trim();
}

const DANGEROUS_PAIRED_TAGS =
  /<\s*(script|iframe|object|embed|applet|foreignObject|audio|video|link|meta|base|form|input|button|textarea|select|iframe)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;

const DANGEROUS_SELF_CLOSING_TAGS =
  /<\s*(script|iframe|object|embed|applet|foreignObject|audio|video|link|meta|base|form|input|button|textarea|select)\b[^>]*\/?\s*>/gi;

const DANGEROUS_ANIMATE_HREF =
  /<\s*(animate|set)\b[^>]*\battributeName\s*=\s*(?:"(?:xlink:)?href"|'(?:xlink:)?href'|(?:xlink:)?href|"(?:on[a-z]+)"|'(?:on[a-z]+)')[^>]*\/?\s*>(?:[\s\S]*?<\s*\/\s*\1\s*>)?/gi;

const EVENT_ATTR_DOUBLE = /\s+on[a-z0-9_-]+\s*=\s*"[^"]*"/gi;
const EVENT_ATTR_SINGLE = /\s+on[a-z0-9_-]+\s*=\s*'[^']*'/gi;
const EVENT_ATTR_UNQUOTED = /\s+on[a-z0-9_-]+\s*=\s*[^\s"'=<>`]+/gi;

const URL_ATTR_RE =
  /\s+((?:xlink:)?href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i;

function isSafeSvgHref(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#')) return true;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return true;
  return false;
}

function sanitizeCssText(css: string): string {
  return css
    .replace(/@import\b[^;]*(;|$)/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/(?:javascript|vbscript)\s*:/gi, '')
    .replace(/behavior\s*:[^;]*(;|$)/gi, '')
    .replace(/-moz-binding\s*:[^;]*(;|$)/gi, '')
    .replace(/url\(\s*(['"]?)\s*(?!#)([^)]+)\1\s*\)/gi, '');
}

export function sanitizeSvg(svg: string): string {
  let out = svg;
  // Strip comments that can hide parser differentials.
  out = out.replace(/<!--[\s\S]*?-->/g, '');
  // Loop tag removal to handle nested obfuscated tags like <scr<script>ipt>.
  for (let i = 0; i < 4; i++) {
    const prev = out;
    out = out.replace(DANGEROUS_PAIRED_TAGS, '');
    out = out.replace(DANGEROUS_SELF_CLOSING_TAGS, '');
    out = out.replace(DANGEROUS_ANIMATE_HREF, '');
    if (out === prev) break;
  }

  // Strip event handler attributes.
  out = out
    .replace(EVENT_ATTR_DOUBLE, '')
    .replace(EVENT_ATTR_SINGLE, '')
    .replace(EVENT_ATTR_UNQUOTED, '');

  // Filter href / xlink:href / src attributes to fragment IDs or safe raster data URIs.
  out = out.replace(
    URL_ATTR_RE,
    (full, attrName: string, dq?: string, sq?: string, uq?: string) => {
      const val = dq ?? sq ?? uq ?? '';
      if (isSafeSvgHref(val)) return full;
      return '';
    },
  );

  // Sanitize inline <style> blocks and style="..." attributes.
  out = out.replace(
    /(<\s*style\b[^>]*>)([\s\S]*?)(<\s*\/\s*style\s*>)/gi,
    (_m, open: string, body: string, close: string) => `${open}${sanitizeCssText(body)}${close}`,
  );
  out = out.replace(
    /\s+style\s*=\s*"([^"]*)"/gi,
    (_m, body: string) => ` style="${sanitizeCssText(body)}"`,
  );
  out = out.replace(
    /\s+style\s*=\s*'([^']*)'/gi,
    (_m, body: string) => ` style='${sanitizeCssText(body)}'`,
  );

  return out.trim();
}

export interface NormalizedVisual {
  content: string;
  byteLength: number;
}

export function ensureSvgXmlns(svg: string): string {
  return svg.replace(/^<svg\b([^>]*)>/i, (full, attrs: string) => {
    if (/\bxmlns\s*=/i.test(attrs)) return full;
    return `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`;
  });
}

export function normalizeVisualContent(format: VisualFormat, rawContent: string): NormalizedVisual {
  const rawBytes = new TextEncoder().encode(rawContent).byteLength;
  if (rawBytes > MAX_VISUAL_CONTENT_BYTES) {
    throw new Error(
      `Visual content exceeds ${Math.round(MAX_VISUAL_CONTENT_BYTES / (1024 * 1024))} MiB limit.`,
    );
  }

  let content: string;
  if (format === 'latex') {
    content = normalizeLatex(rawContent);
  } else if (format === 'svg') {
    const extracted = extractSvg(rawContent);
    if (!extracted) {
      throw new Error('Invalid SVG: expected an <svg>...</svg> element.');
    }
    content = ensureSvgXmlns(sanitizeSvg(extracted));
    if (!/^<svg[\s>]/i.test(content) || !/<\/svg>$/i.test(content)) {
      throw new Error('Invalid SVG after sanitization.');
    }
  } else {
    content = unwrapCodeFence(rawContent);
  }

  if (!content.trim()) {
    throw new Error(`Empty ${format} content.`);
  }

  const byteLength = new TextEncoder().encode(content).byteLength;
  return { content, byteLength };
}
