export const formats = {
  mp4: ['video', 'video/mp4'],
  m4v: ['video', 'video/mp4'],
  webm: ['video', 'video/webm'],
  mov: ['video', 'video/quicktime'],
  ogv: ['video', 'video/ogg'],
  mp3: ['audio', 'audio/mpeg'],
  wav: ['audio', 'audio/wav'],
  m4a: ['audio', 'audio/mp4'],
  aac: ['audio', 'audio/aac'],
  ogg: ['audio', 'audio/ogg'],
  oga: ['audio', 'audio/ogg'],
  opus: ['audio', 'audio/ogg'],
  flac: ['audio', 'audio/flac'],
  aif: ['audio', 'audio/aiff'],
  aiff: ['audio', 'audio/aiff'],
  glb: ['model', 'model/gltf-binary'],
  gltf: ['model', 'model/gltf+json'],
  stl: ['model', 'model/stl'],
  obj: ['model', 'model/obj'],
  ply: ['model', 'model/ply'],
} as const;

export type MediaKind = 'audio' | 'video' | 'model';
export type PreviewTransport = 'web' | 'frame';

// file.url() / file.readBytes() download the entire file, including on a remote host.
export const MAX_PREVIEW_BYTES = 1024 * 1024 * 1024;
export const MAX_MODEL_PREVIEW_BYTES = 128 * 1024 * 1024;
export const MAX_MOBILE_PREVIEW_BYTES = 48 * 1024 * 1024;
export const MAX_MOBILE_MODEL_BYTES = 32 * 1024 * 1024;

export function maxPreviewBytes(kind: MediaKind, transport: PreviewTransport = 'web'): number {
  if (transport === 'frame') {
    return kind === 'model' ? MAX_MOBILE_MODEL_BYTES : MAX_MOBILE_PREVIEW_BYTES;
  }
  return kind === 'model' ? MAX_MODEL_PREVIEW_BYTES : MAX_PREVIEW_BYTES;
}

export function mediaFormat(extension: string) {
  const key = extension.replace(/^\./, '').toLowerCase();
  return Object.hasOwn(formats, key) ? formats[key as keyof typeof formats] : undefined;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${Number((bytes / 1024 ** 2).toFixed(1))} MiB`;
  return `${Number((bytes / 1024 ** 3).toFixed(2))} GiB`;
}

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const whole = Math.floor(seconds),
    s = String(whole % 60).padStart(2, '0');
  const minutes = Math.floor(whole / 60);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${s}`
    : `${minutes}:${s}`;
}

export function formatCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count >= 1_000_000) return `${Number((count / 1_000_000).toFixed(1))}M`;
  if (count >= 10_000) return `${Number((count / 1_000).toFixed(1))}K`;
  return Math.floor(count).toLocaleString('en-US');
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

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

export function base64ToBytes(input: string): Uint8Array {
  const cleaned = input.replace(/[\r\n\t\s]+/g, '');
  if (!cleaned.length) return new Uint8Array(0);
  if (cleaned.length % 4 !== 0) throw new Error('Invalid base64 length');
  let pad = 0;
  if (cleaned.endsWith('==')) pad = 2;
  else if (cleaned.endsWith('=')) pad = 1;
  const out = new Uint8Array((cleaned.length / 4) * 3 - pad);
  let write = 0;
  for (let i = 0; i < cleaned.length; i += 4) {
    const c0 = cleaned.charCodeAt(i);
    const c1 = cleaned.charCodeAt(i + 1);
    const c2 = cleaned.charCodeAt(i + 2);
    const c3 = cleaned.charCodeAt(i + 3);
    const v0 = c0 < 128 ? BASE64_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1]! : -1;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2]! : -1;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3]! : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw new Error('Invalid base64 character');
    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[write++] = (triplet >> 16) & 255;
    if (c2 !== 61 && write < out.length) out[write++] = (triplet >> 8) & 255;
    if (c3 !== 61 && write < out.length) out[write++] = triplet & 255;
  }
  return out;
}
