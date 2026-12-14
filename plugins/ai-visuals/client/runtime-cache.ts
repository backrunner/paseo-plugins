import { bytesToBase64, type RuntimeEngine } from '../shared/contracts';

// Safely below HtmlFrame's 4 MB JSON message cap (768 KiB raw -> ~1.02 MiB base64).
const CHUNK_BYTES = 768 * 1024;

type RuntimeEncoding = 'gzip' | 'utf8';

const runtimeCache = new Map<string, Uint8Array>();
const inFlight = new Map<string, Promise<Uint8Array>>();

export function getCachedRuntime(
  hostId: string,
  engine: RuntimeEngine,
  encoding: RuntimeEncoding,
): Uint8Array | undefined {
  return runtimeCache.get(`${hostId}:${engine}:${encoding}`);
}

export async function loadRuntimeCached(
  hostId: string,
  engine: RuntimeEngine,
  encoding: RuntimeEncoding,
  fetcher: (input: { engine: RuntimeEngine; encoding: RuntimeEncoding }) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const key = `${hostId}:${engine}:${encoding}`;
  const cached = runtimeCache.get(key);
  if (cached) return cached;

  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = fetcher({ engine, encoding })
    .then((bytes) => {
      runtimeCache.set(key, bytes);
      inFlight.delete(key);
      return bytes;
    })
    .catch((err) => {
      inFlight.delete(key);
      throw err;
    });

  inFlight.set(key, promise);
  return promise;
}

export function postRuntimeToFrame(
  post: (message: unknown) => void,
  engine: RuntimeEngine,
  encoding: RuntimeEncoding,
  bytes: Uint8Array,
): void {
  post({ type: 'runtime-start', engine, encoding });
  let index = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + CHUNK_BYTES));
    post({
      type: 'runtime-chunk',
      engine,
      index: index++,
      data: bytesToBase64(slice),
    });
  }
  post({ type: 'runtime-end', engine });
}
