import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_MODEL_PREVIEW_BYTES, MAX_PREVIEW_BYTES } from '../shared/media';
import { MAX_CHUNK_BYTES, MEDIA_FILE_CHANGED_ERROR, MEDIA_FILE_DELETED_ERROR } from '../shared/rpc';
import { readMediaChunk, statMediaFile } from './reader';

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'media-preview-reader-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('statMediaFile and readMediaChunk read exact byte ranges across chunk boundaries', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'clip.mp4');
    const payload = Uint8Array.from({ length: 10_005 }, (_, i) => (i * 31 + 7) & 255);
    await writeFile(filePath, payload);

    const info = await statMediaFile({ path: filePath });
    assert.equal(info.status, 'ok');
    assert.equal(info.size, payload.byteLength);
    assert.equal(info.limit, MAX_PREVIEW_BYTES);
    assert.ok(info.version);

    const out = new Uint8Array(payload.byteLength);
    const chunkSize = 2048;
    for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
      const chunk = await readMediaChunk({
        path: filePath,
        offset,
        length: chunkSize,
        expectedVersion: info.version,
      });
      out.set(chunk, offset);
    }
    assert.deepEqual(out, payload);

    const pastEnd = await readMediaChunk({
      path: filePath,
      offset: payload.byteLength + 100,
      length: 64,
      expectedVersion: info.version,
    });
    assert.equal(pastEnd.byteLength, 0);
  });
});

test('readMediaChunk resolves relative paths via workspace directory and follows media symlinks', async () => {
  await withTempDir(async (dir) => {
    const sub = join(dir, 'assets');
    await mkdir(sub);
    const real = join(sub, 'audio.mp3');
    const data = new Uint8Array([1, 2, 3, 4, 5, 6]);
    await writeFile(real, data);
    await symlink(real, join(dir, 'linked.mp3'));

    const resolver = async (workspaceId: string) => (workspaceId === 'ws-1' ? dir : null);

    const statRes = await statMediaFile({ workspaceId: 'ws-1', path: 'linked.mp3' }, resolver);
    assert.equal(statRes.status, 'ok');
    assert.equal(statRes.size, data.byteLength);

    const chunk = await readMediaChunk(
      { workspaceId: 'ws-1', path: 'linked.mp3', offset: 2, length: 3 },
      resolver,
    );
    assert.deepEqual(chunk, new Uint8Array([3, 4, 5]));
  });
});

test('readMediaChunk rejects non-media extensions, directories, missing files, and stale versions', async () => {
  await withTempDir(async (dir) => {
    const secret = join(dir, '.env');
    await writeFile(secret, 'API_KEY=secret');
    assert.deepEqual(await statMediaFile({ path: secret }), { status: 'unsupported' });
    await assert.rejects(
      () => readMediaChunk({ path: secret, offset: 0, length: 16 }),
      /Unsupported media file/,
    );

    const empty = join(dir, 'empty.wav');
    await writeFile(empty, new Uint8Array(0));
    const emptyStat = await statMediaFile({ path: empty });
    assert.equal(emptyStat.status, 'empty');
    assert.equal(emptyStat.size, 0);

    const missing = join(dir, 'missing.mp4');
    assert.deepEqual(await statMediaFile({ path: missing }), { status: 'deleted' });
    await assert.rejects(
      () => readMediaChunk({ path: missing, offset: 0, length: 16 }),
      new RegExp(MEDIA_FILE_DELETED_ERROR),
    );

    const video = join(dir, 'changing.mp4');
    await writeFile(video, new Uint8Array([10, 20, 30, 40]));
    const first = await statMediaFile({ path: video });
    assert.equal(first.status, 'ok');

    await writeFile(video, new Uint8Array([10, 20, 30, 40, 50]));
    await assert.rejects(
      () =>
        readMediaChunk({
          path: video,
          offset: 0,
          length: 4,
          expectedVersion: first.version,
        }),
      new RegExp(MEDIA_FILE_CHANGED_ERROR),
    );

    await assert.rejects(
      () => readMediaChunk({ path: video, offset: 0, length: MAX_CHUNK_BYTES + 1 }),
      /Invalid chunk length/,
    );
    await assert.rejects(
      () => readMediaChunk({ path: `${video}\0`, offset: 0, length: 4 }),
      /Invalid file path/,
    );
  });
});

test('statMediaFile enforces 3D model and media preview size caps', async () => {
  await withTempDir(async (dir) => {
    const bigModel = join(dir, 'huge.glb');
    const fh = await open(bigModel, 'w');
    try {
      await fh.truncate(MAX_MODEL_PREVIEW_BYTES + 1);
    } finally {
      await fh.close();
    }
    const info = await statMediaFile({ path: bigModel });
    assert.deepEqual(info, { status: 'large', limit: MAX_MODEL_PREVIEW_BYTES });
    await assert.rejects(
      () => readMediaChunk({ path: bigModel, offset: 0, length: 16 }),
      /exceeds media preview limit/,
    );
  });
});
