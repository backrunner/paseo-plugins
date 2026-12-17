import type { PluginFile } from '@getpaseo/plugin/client';
import {
  maxPreviewBytes,
  mediaFormat,
  type MediaKind,
  type PreviewTransport,
} from '../shared/media';
import {
  CHUNK_READ_BYTES,
  CHUNK_READ_CONCURRENCY,
  DIRECT_FILE_READ_MAX_BYTES,
  MEDIA_FILE_CHANGED_ERROR,
  MEDIA_FILE_DELETED_ERROR,
  isInvokeStringLimitError,
  isRpcUnavailableError,
} from '../shared/rpc';

export type FileState =
  | { status: 'loading'; loadedBytes?: number; totalBytes?: number }
  | { status: 'ready'; kind: 'audio' | 'video'; url: string }
  | { status: 'ready-bytes'; kind: MediaKind; bytes: Uint8Array }
  | {
      status: 'blocked';
      reason: 'large' | 'empty' | 'unsupported' | 'deleted';
      limit?: number;
    }
  | { status: 'error'; message: string };

export interface MediaChunkStatResult {
  status: 'ok' | 'deleted' | 'unsupported' | 'large' | 'empty';
  size?: number;
  version?: string;
  limit?: number;
}

export interface ChunkReader {
  stat(input: { workspaceId?: string; path: string }): Promise<MediaChunkStatResult>;
  readChunk(input: {
    workspaceId?: string;
    path: string;
    offset: number;
    length: number;
    expectedVersion?: string;
  }): Promise<Uint8Array>;
}

export interface ObserveFileOptions {
  transport?: PreviewTransport;
  workspaceId?: string;
  chunkReader?: ChunkReader;
  directReadMaxBytes?: number;
  chunkSize?: number;
  concurrency?: number;
  createObjectUrl?: (chunks: readonly Uint8Array[], mimeType: string) => string;
  revokeObjectUrl?: (url: string) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isErrorCode(error: unknown, code: string): boolean {
  return errorMessage(error).includes(code);
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

// Stop old reads from reviving a deleted/replaced file or an unmounted player.
// URLs returned by Paseo's file.url() belong to Paseo and are never revoked here.
// Blob URLs created from chunked RPC reads belong to this observer and are revoked
// on replacement, deletion, error, or unmount.
export function observeFile(
  file: PluginFile,
  update: (state: FileState) => void,
  options: ObserveFileOptions = {},
) {
  const transport: PreviewTransport = options.transport ?? 'web';
  const directReadMaxBytes = options.directReadMaxBytes ?? DIRECT_FILE_READ_MAX_BYTES;
  const chunkSize = Math.max(1, options.chunkSize ?? CHUNK_READ_BYTES);
  const concurrency = Math.max(1, options.concurrency ?? CHUNK_READ_CONCURRENCY);
  const { workspaceId, chunkReader, createObjectUrl, revokeObjectUrl } = options;

  let active = true,
    generation = 0,
    reading = false,
    pending = false,
    ownedObjectUrl: string | null = null;

  const emit = (state: FileState, nextOwnedUrl: string | null = null) => {
    const previousOwned = ownedObjectUrl;
    ownedObjectUrl = nextOwnedUrl;
    update(state);
    if (previousOwned && previousOwned !== nextOwnedUrl) {
      revokeObjectUrl?.(previousOwned);
    }
  };

  const releaseOwnedUrl = () => {
    if (!ownedObjectUrl) return;
    const prev = ownedObjectUrl;
    ownedObjectUrl = null;
    revokeObjectUrl?.(prev);
  };

  const loadDirect = async (
    current: number,
    kind: MediaKind,
    limit: number,
    needsBytes: boolean,
  ) => {
    if (needsBytes) {
      const bytes = await file.readBytes();
      if (!active || current !== generation) return;
      if (bytes.byteLength > limit || file.size > limit) {
        emit({ status: 'blocked', reason: 'large', limit });
      } else if (bytes.byteLength === 0) {
        emit({ status: 'blocked', reason: 'empty' });
      } else {
        emit({ status: 'ready-bytes', kind, bytes });
      }
      return;
    }

    const url = await file.url();
    if (!active || current !== generation) return;
    if (file.size > limit) emit({ status: 'blocked', reason: 'large', limit });
    else if (!url.startsWith('blob:'))
      emit({ status: 'error', message: 'Expected a local media URL' });
    else emit({ status: 'ready', kind: kind as 'audio' | 'video', url });
  };

  const loadViaChunks = async (
    current: number,
    kind: MediaKind,
    mimeType: string,
    limit: number,
    needsBytes: boolean,
  ) => {
    if (!chunkReader) throw new Error('Chunked media reader unavailable');
    if (!needsBytes && !createObjectUrl) throw new Error('Object URL helper unavailable');

    for (let retry = 0; retry < 3; retry++) {
      if (!active || current !== generation) return;
      const info = await chunkReader.stat({ workspaceId, path: file.path });
      if (!active || current !== generation) return;

      if (info.status === 'deleted') {
        emit({ status: 'blocked', reason: 'deleted' });
        return;
      }
      if (info.status === 'unsupported') {
        emit({ status: 'blocked', reason: 'unsupported' });
        return;
      }
      if (info.status === 'empty' || info.size === 0) {
        emit({ status: 'blocked', reason: 'empty' });
        return;
      }
      if (info.status === 'large' || (info.size !== undefined && info.size > limit)) {
        const effectiveLimit = info.limit ? Math.min(limit, info.limit) : limit;
        emit({ status: 'blocked', reason: 'large', limit: effectiveLimit });
        return;
      }
      if (info.size === undefined || info.size < 0) {
        throw new Error('Invalid media file size');
      }

      const totalBytes = info.size;
      const chunkCount = Math.ceil(totalBytes / chunkSize);
      const chunks = new Array<Uint8Array>(chunkCount);
      const progressStep = Math.max(chunkSize, Math.floor(totalBytes / 40));
      let nextIndex = 0;
      let loadedBytes = 0;
      let lastReported = 0;
      let workerError: unknown = null;

      emit({ status: 'loading', loadedBytes: 0, totalBytes });

      const worker = async () => {
        while (active && current === generation && workerError === null) {
          const index = nextIndex++;
          if (index >= chunkCount) return;
          const offset = index * chunkSize;
          const length = Math.min(chunkSize, totalBytes - offset);
          try {
            const bytes = await chunkReader.readChunk({
              workspaceId,
              path: file.path,
              offset,
              length,
              expectedVersion: info.version,
            });
            if (!active || current !== generation || workerError !== null) return;
            if (bytes.byteLength !== length) {
              workerError = new Error(MEDIA_FILE_CHANGED_ERROR);
              return;
            }
            chunks[index] = bytes;
            loadedBytes += bytes.byteLength;
            if (loadedBytes === totalBytes || loadedBytes - lastReported >= progressStep) {
              lastReported = loadedBytes;
              update({ status: 'loading', loadedBytes, totalBytes });
            }
          } catch (error) {
            if (workerError === null) workerError = error;
            return;
          }
        }
      };

      const workerCount = Math.min(concurrency, chunkCount);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));

      if (!active || current !== generation) return;
      if (workerError !== null) {
        if (isErrorCode(workerError, MEDIA_FILE_DELETED_ERROR)) {
          emit({ status: 'blocked', reason: 'deleted' });
          return;
        }
        if (isErrorCode(workerError, MEDIA_FILE_CHANGED_ERROR) && retry < 2) {
          continue;
        }
        throw workerError;
      }

      if (needsBytes) {
        const merged = concatChunks(chunks, totalBytes);
        if (!active || current !== generation) return;
        emit({ status: 'ready-bytes', kind, bytes: merged });
        return;
      }

      const url = createObjectUrl!(chunks, mimeType);
      if (!active || current !== generation) {
        revokeObjectUrl?.(url);
        return;
      }
      if (!url.startsWith('blob:')) {
        revokeObjectUrl?.(url);
        emit({ status: 'error', message: 'Expected a local media URL' });
        return;
      }
      emit({ status: 'ready', kind: kind as 'audio' | 'video', url }, url);
      return;
    }
  };

  const load = async () => {
    if (!active) return;
    const current = ++generation;
    pending = false;
    const format = mediaFormat(file.extension);
    if (!format) {
      emit({ status: 'blocked', reason: 'unsupported' });
      return;
    }
    const [kind, mimeType] = format;
    const limit = maxPreviewBytes(kind, transport);
    if (file.size > limit) {
      emit({ status: 'blocked', reason: 'large', limit });
      return;
    }
    if (file.size === 0) {
      emit({ status: 'blocked', reason: 'empty' });
      return;
    }
    emit({ status: 'loading' });
    // The host cannot cancel file.url() / file.readBytes(). Coalesce changes instead of
    // holding several full-size transfers in memory at the same time.
    if (reading) {
      pending = true;
      return;
    }
    reading = true;
    pending = false;
    try {
      const needsBytes = transport === 'frame' || kind === 'model';
      const canUseChunks = Boolean(chunkReader) && (needsBytes || Boolean(createObjectUrl));
      const preferChunks = canUseChunks && file.size > directReadMaxBytes;

      if (preferChunks) {
        try {
          await loadViaChunks(current, kind, mimeType, limit, needsBytes);
        } catch (chunkError) {
          if (!active || current !== generation) return;
          if (isRpcUnavailableError(chunkError)) {
            await loadDirect(current, kind, limit, needsBytes);
          } else {
            throw chunkError;
          }
        }
      } else {
        try {
          await loadDirect(current, kind, limit, needsBytes);
        } catch (directError) {
          if (!active || current !== generation) return;
          if (canUseChunks && isInvokeStringLimitError(directError)) {
            await loadViaChunks(current, kind, mimeType, limit, needsBytes);
          } else {
            throw directError;
          }
        }
      }
    } catch (error) {
      if (active && current === generation)
        emit({
          status: 'error',
          message: errorMessage(error),
        });
    } finally {
      reading = false;
      if (active && pending) void load();
    }
  };
  const unwatch = file.watch((event) => {
    if (!active) return;
    if (event.type === 'deleted') {
      generation++;
      pending = false;
      emit({ status: 'blocked', reason: 'deleted' });
    } else if (event.type === 'changed') void load();
  });
  void load();
  return () => {
    active = false;
    generation++;
    unwatch();
    releaseOwnedUrl();
  };
}
