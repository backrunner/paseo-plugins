import { gunzipSync } from 'node:zlib';
import type { RuntimeEngine } from '../shared/contracts';
import {
  INFOGRAPHIC_JS_GZIP_BASE64,
  KATEX_CSS_GZIP_BASE64,
  MERMAID_JS_GZIP_BASE64,
} from './runtimes.generated';

const gzipCache = new Map<RuntimeEngine, Uint8Array>();
const utf8Cache = new Map<RuntimeEngine, Uint8Array>();

function sourceBase64(engine: RuntimeEngine): string {
  switch (engine) {
    case 'katex-css':
      return KATEX_CSS_GZIP_BASE64;
    case 'mermaid':
      return MERMAID_JS_GZIP_BASE64;
    case 'infographic':
      return INFOGRAPHIC_JS_GZIP_BASE64;
  }
}

export function getRuntimeBytes(engine: RuntimeEngine, encoding: 'gzip' | 'utf8'): Uint8Array {
  let gz = gzipCache.get(engine);
  if (!gz) {
    const buf = Buffer.from(sourceBase64(engine), 'base64');
    gz = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    gzipCache.set(engine, gz);
  }
  if (encoding === 'gzip') return gz;

  let plain = utf8Cache.get(engine);
  if (!plain) {
    const buf = gunzipSync(gz);
    plain = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    utf8Cache.set(engine, plain);
  }
  return plain;
}
