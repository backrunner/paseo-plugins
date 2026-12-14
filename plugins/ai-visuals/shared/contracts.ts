import { defineRpc } from '@getpaseo/plugin';
import { z } from 'zod';

export const TOOL_NAME = 'render_visual';
export const TIMELINE_KIND = 'ai-visual';

export const VISUAL_FORMATS = ['mermaid', 'latex', 'svg', 'infographic'] as const;
export type VisualFormat = (typeof VISUAL_FORMATS)[number];
export const visualFormatSchema = z.enum(VISUAL_FORMATS);

export const RUNTIME_ENGINES = ['katex-css', 'mermaid', 'infographic'] as const;
export type RuntimeEngine = (typeof RUNTIME_ENGINES)[number];
export const runtimeEngineSchema = z.enum(RUNTIME_ENGINES);

// Paseo caps plugin timeline data at 64 KiB after JSON serialization.
export const INLINE_PAYLOAD_MAX_BYTES = 44 * 1024;
export const MAX_VISUAL_CONTENT_BYTES = 2 * 1024 * 1024;

export const renderVisualInputSchema = z.object({
  format: visualFormatSchema,
  content: z.string().min(1),
  title: z.string().max(160).optional(),
});
export type RenderVisualInput = z.infer<typeof renderVisualInputSchema>;

export const visualTimelineDataSchema = z.object({
  visualId: z.string().min(1),
  format: visualFormatSchema,
  title: z.string().optional(),
  content: z.string().optional(),
  renderedHtml: z.string().optional(),
  external: z.boolean().optional(),
  byteLength: z.number().int().nonnegative(),
});
export type VisualTimelineData = z.infer<typeof visualTimelineDataSchema>;

export const getVisualRpc = defineRpc({
  name: 'visual.get',
  input: z.object({
    visualId: z.string().min(1),
  }),
  output: z.object({
    found: z.boolean(),
    format: visualFormatSchema.optional(),
    title: z.string().optional(),
    content: z.string().optional(),
    renderedHtml: z.string().optional(),
  }),
});

export const getRuntimeRpc = defineRpc({
  name: 'visual.runtime',
  input: z.object({
    engine: runtimeEngineSchema,
    encoding: z.enum(['gzip', 'utf8']).default('gzip'),
  }),
  output: z.instanceof(Uint8Array),
});

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 3 * 4096;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(bytes.length, offset + chunkSize);
    let chunk = '';
    for (let i = offset; i < end; i += 3) {
      const a = bytes[i]!;
      const hasB = i + 1 < end;
      const hasC = i + 2 < end;
      const b = hasB ? bytes[i + 1]! : 0;
      const c = hasC ? bytes[i + 2]! : 0;
      const triplet = (a << 16) | (b << 8) | c;
      chunk +=
        BASE64_ALPHABET[(triplet >> 18) & 63]! +
        BASE64_ALPHABET[(triplet >> 12) & 63]! +
        (hasB ? BASE64_ALPHABET[(triplet >> 6) & 63]! : '=') +
        (hasC ? BASE64_ALPHABET[triplet & 63]! : '=');
    }
    parts.push(chunk);
  }
  return parts.join('');
}
