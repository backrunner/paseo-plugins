import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginFile, PluginFileEvent } from '@getpaseo/plugin/client';
import { observeFile, type ChunkReader, type FileState } from './load';
import {
  MAX_MOBILE_MODEL_BYTES,
  MAX_MOBILE_PREVIEW_BYTES,
  MAX_MODEL_PREVIEW_BYTES,
  MAX_PREVIEW_BYTES,
} from '../shared/media';
import {
  DIRECT_FILE_READ_MAX_BYTES,
  MEDIA_FILE_CHANGED_ERROR,
  MEDIA_FILE_DELETED_ERROR,
} from '../shared/rpc';

function fixture() {
  let listener: ((event: PluginFileEvent) => void) | undefined;
  const reads: { resolve(url: string): void; reject(error: Error): void }[] = [];
  const byteReads: { resolve(bytes: Uint8Array): void; reject(error: Error): void }[] = [];
  const states: FileState[] = [];
  const file = {
    path: '/workspace/sample.mp4',
    name: 'sample.mp4',
    size: 1024,
    extension: 'mp4',
    url() {
      return new Promise<string>((resolve, reject) => reads.push({ resolve, reject }));
    },
    readBytes() {
      return new Promise<Uint8Array>((resolve, reject) => byteReads.push({ resolve, reject }));
    },
    watch(cb: typeof listener) {
      listener = cb;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as PluginFile;
  return {
    file,
    reads,
    byteReads,
    states,
    update: (state: FileState) => states.push(state),
    emit: (type: 'changed' | 'deleted') => listener?.({ type }),
    watching: () => !!listener,
  };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('large, empty and unsupported files are rejected before downloading', () => {
  for (const [size, extension, reason, transport] of [
    [MAX_PREVIEW_BYTES + 1, 'mp4', 'large', 'web'],
    [MAX_MODEL_PREVIEW_BYTES + 1, 'glb', 'large', 'web'],
    [MAX_MOBILE_PREVIEW_BYTES + 1, 'mp4', 'large', 'frame'],
    [MAX_MOBILE_MODEL_BYTES + 1, 'stl', 'large', 'frame'],
    [0, 'mp3', 'empty', 'web'],
    [0, 'obj', 'empty', 'web'],
    [10, 'html', 'unsupported', 'web'],
  ] as const) {
    const f = fixture();
    Object.assign(f.file, { size, extension });
    const stop = observeFile(f.file, f.update, { transport });
    assert.equal(f.reads.length, 0);
    assert.equal(f.byteReads.length, 0);
    const last = f.states.at(-1);
    assert.equal(last?.status, 'blocked');
    assert.equal(last?.status === 'blocked' ? last.reason : undefined, reason);
    stop();
  }
});

test('3D models and mobile frame media load via readBytes', async () => {
  const modelFix = fixture();
  Object.assign(modelFix.file, { extension: 'glb', size: 128 });
  const stopModel = observeFile(modelFix.file, modelFix.update, { transport: 'web' });
  assert.equal(modelFix.reads.length, 0);
  assert.equal(modelFix.byteReads.length, 1);
  const payload = new Uint8Array([1, 2, 3, 4]);
  modelFix.byteReads[0]!.resolve(payload);
  await flush();
  assert.deepEqual(modelFix.states.at(-1), {
    status: 'ready-bytes',
    kind: 'model',
    bytes: payload,
  });
  stopModel();

  const frameMedia = fixture();
  Object.assign(frameMedia.file, { extension: 'mp4', size: 128 });
  const stopFrame = observeFile(frameMedia.file, frameMedia.update, { transport: 'frame' });
  assert.equal(frameMedia.reads.length, 0);
  assert.equal(frameMedia.byteReads.length, 1);
  frameMedia.byteReads[0]!.resolve(payload);
  await flush();
  assert.deepEqual(frameMedia.states.at(-1), {
    status: 'ready-bytes',
    kind: 'video',
    bytes: payload,
  });
  stopFrame();
});

test('deletion wins over a pending read and recreation reloads', async () => {
  const f = fixture(),
    stop = observeFile(f.file, f.update);
  f.emit('deleted');
  f.reads[0]!.resolve('blob:old');
  await flush();
  assert.deepEqual(f.states.at(-1), { status: 'blocked', reason: 'deleted' });
  f.emit('changed');
  f.reads[1]!.resolve('blob:new');
  await flush();
  assert.deepEqual(f.states.at(-1), { status: 'ready', kind: 'video', url: 'blob:new' });
  stop();
});

test('latest change wins and unmount cancels updates and removes watcher', async () => {
  const f = fixture(),
    stop = observeFile(f.file, f.update);
  f.emit('changed');
  f.emit('changed');
  assert.equal(f.reads.length, 1, 'changes wait for the in-flight host read');
  f.reads[0]!.resolve('blob:old');
  await flush();
  assert.equal(f.reads.length, 2, 'rapid changes coalesce into one new read');
  assert.equal(
    f.states.some((s) => s.status === 'ready'),
    false,
  );
  f.reads[1]!.resolve('blob:new');
  await flush();
  assert.deepEqual(f.states.at(-1), { status: 'ready', kind: 'video', url: 'blob:new' });
  f.emit('changed');
  stop();
  const count = f.states.length;
  f.reads[2]!.resolve('blob:unmounted');
  await flush();
  assert.equal(f.states.length, count);
  assert.equal(f.watching(), false);
});

test('files above the former limit and up to 1 GiB can be previewed', async () => {
  for (const size of [96 * 1024 * 1024, 1024 ** 3]) {
    const f = fixture();
    Object.assign(f.file, { size });
    const stop = observeFile(f.file, f.update);
    assert.equal(f.reads.length, 1);
    f.reads[0]!.resolve('blob:large');
    await flush();
    assert.deepEqual(f.states.at(-1), { status: 'ready', kind: 'video', url: 'blob:large' });
    stop();
  }
});

test('deletion cancels a queued replacement read', async () => {
  const f = fixture(),
    stop = observeFile(f.file, f.update);
  f.emit('changed');
  f.emit('deleted');
  f.reads[0]!.resolve('blob:old');
  await flush();
  assert.equal(f.reads.length, 1);
  assert.deepEqual(f.states.at(-1), { status: 'blocked', reason: 'deleted' });
  stop();
});

test('a growing file stops playback without downloading the new large version', async () => {
  const f = fixture(),
    stop = observeFile(f.file, f.update);
  f.reads[0]!.resolve('blob:first');
  await flush();
  Object.assign(f.file, { size: MAX_PREVIEW_BYTES + 1 });
  f.emit('changed');
  assert.equal(f.reads.length, 1);
  assert.deepEqual(f.states.at(-1), {
    status: 'blocked',
    reason: 'large',
    limit: MAX_PREVIEW_BYTES,
  });
  stop();
});

test('read failure can recover, and external URLs are rejected', async () => {
  const f = fixture(),
    stop = observeFile(f.file, f.update);
  f.reads[0]!.reject(new Error('Disconnected'));
  await flush();
  assert.deepEqual(f.states.at(-1), { status: 'error', message: 'Disconnected' });
  f.emit('changed');
  f.reads[1]!.resolve('https://example.com/media.mp4');
  await flush();
  assert.equal(f.states.at(-1)?.status, 'error');
  f.emit('changed');
  f.reads[2]!.resolve('blob:local');
  await flush();
  assert.equal(f.states.at(-1)?.status, 'ready');
  stop();
});

test('large files use chunked RPC, assemble Blob URLs without calling file.url(), and revoke owned URLs', async () => {
  const f = fixture();
  const payload = Uint8Array.from({ length: 10 }, (_, i) => i + 1);
  Object.assign(f.file, { size: DIRECT_FILE_READ_MAX_BYTES + 1, extension: 'mp4' });

  const requestedRanges: Array<{ offset: number; length: number }> = [];
  const createdBlobs: Array<{ chunks: readonly Uint8Array[]; mimeType: string; url: string }> = [];
  const revokedUrls: string[] = [];
  let urlSeq = 0;

  const chunkReader: ChunkReader = {
    async stat() {
      return { status: 'ok', size: payload.byteLength, version: 'v1' };
    },
    async readChunk({ offset, length }) {
      requestedRanges.push({ offset, length });
      return payload.subarray(offset, offset + length);
    },
  };

  const stop = observeFile(f.file, f.update, {
    workspaceId: 'ws-1',
    chunkReader,
    chunkSize: 4,
    concurrency: 2,
    createObjectUrl(chunks, mimeType) {
      const url = `blob:chunked-${++urlSeq}`;
      createdBlobs.push({ chunks: [...chunks], mimeType, url });
      return url;
    },
    revokeObjectUrl(url) {
      revokedUrls.push(url);
    },
  });

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(f.reads.length, 0, 'file.url() must not be called for files above direct threshold');
  assert.deepEqual(
    requestedRanges.sort((a, b) => a.offset - b.offset),
    [
      { offset: 0, length: 4 },
      { offset: 4, length: 4 },
      { offset: 8, length: 2 },
    ],
  );
  assert.equal(createdBlobs.length, 1);
  assert.equal(createdBlobs[0]!.mimeType, 'video/mp4');
  assert.deepEqual(
    Buffer.concat(createdBlobs[0]!.chunks.map((c) => Buffer.from(c))),
    Buffer.from(payload),
  );
  assert.deepEqual(f.states.at(-1), { status: 'ready', kind: 'video', url: 'blob:chunked-1' });
  assert.equal(revokedUrls.length, 0);

  // File change replaces and revokes the previous plugin-owned Blob URL.
  f.emit('changed');
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(f.states.at(-1), { status: 'ready', kind: 'video', url: 'blob:chunked-2' });
  assert.deepEqual(revokedUrls, ['blob:chunked-1']);

  // Unmount revokes the active plugin-owned Blob URL.
  stop();
  assert.deepEqual(revokedUrls, ['blob:chunked-1', 'blob:chunked-2']);
});

test('falls back to chunked RPC when file.url() hits paseo:invoke V8 string length error', async () => {
  const f = fixture();
  const payload = new Uint8Array([9, 8, 7, 6, 5]);
  Object.assign(f.file, { size: 500, extension: 'mp4' });

  let chunkCalls = 0;
  const revoked: string[] = [];
  const chunkReader: ChunkReader = {
    async stat() {
      return { status: 'ok', size: payload.byteLength, version: 'v1' };
    },
    async readChunk({ offset, length }) {
      chunkCalls++;
      return payload.subarray(offset, offset + length);
    },
  };

  const stop = observeFile(f.file, f.update, {
    chunkReader,
    chunkSize: 3,
    createObjectUrl: () => 'blob:fallback-url',
    revokeObjectUrl: (url) => revoked.push(url),
  });

  assert.equal(f.reads.length, 1);
  f.reads[0]!.reject(
    new Error(
      "Error invoking remote method 'paseo:invoke': Error: Cannot create a string longer than 0x1fffffe8 characters",
    ),
  );
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(chunkCalls, 2);
  assert.deepEqual(f.states.at(-1), { status: 'ready', kind: 'video', url: 'blob:fallback-url' });
  stop();
  assert.deepEqual(revoked, ['blob:fallback-url']);
});

test('chunked RPC retries on concurrent file change and blocks on mid-stream deletion', async () => {
  const f = fixture();
  Object.assign(f.file, { size: DIRECT_FILE_READ_MAX_BYTES + 1, extension: 'glb' });

  let version = 'v1';
  let firstChunkFailed = false;
  const v2Bytes = new Uint8Array([11, 22, 33, 44, 55]);
  const chunkReader: ChunkReader = {
    async stat() {
      return { status: 'ok', size: v2Bytes.byteLength, version };
    },
    async readChunk({ offset, length, expectedVersion }) {
      if (!firstChunkFailed && expectedVersion === 'v1') {
        firstChunkFailed = true;
        version = 'v2';
        throw new Error(MEDIA_FILE_CHANGED_ERROR);
      }
      if (version === 'deleted') throw new Error(MEDIA_FILE_DELETED_ERROR);
      return v2Bytes.subarray(offset, offset + length);
    },
  };

  const stop = observeFile(f.file, f.update, {
    chunkReader,
    chunkSize: 2,
    concurrency: 1,
  });

  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(f.states.at(-1), {
    status: 'ready-bytes',
    kind: 'model',
    bytes: v2Bytes,
  });

  version = 'deleted';
  f.emit('changed');
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(f.states.at(-1), { status: 'blocked', reason: 'deleted' });
  stop();
});

test('falls back to direct file.url() when server chunk RPC is unavailable', async () => {
  const f = fixture();
  Object.assign(f.file, { size: DIRECT_FILE_READ_MAX_BYTES + 1, extension: 'mp4' });

  const chunkReader: ChunkReader = {
    async stat() {
      throw new Error('Unknown plugin RPC method: media.stat');
    },
    async readChunk() {
      throw new Error('unreachable');
    },
  };

  const stop = observeFile(f.file, f.update, {
    chunkReader,
    createObjectUrl: () => 'blob:unused',
  });

  await flush();
  assert.equal(f.reads.length, 1);
  f.reads[0]!.resolve('blob:direct-host');
  await flush();
  assert.deepEqual(f.states.at(-1), { status: 'ready', kind: 'video', url: 'blob:direct-host' });
  stop();
});
