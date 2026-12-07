import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  base64ToBytes,
  bytesToBase64,
  formatCount,
  formatTime,
  MAX_MOBILE_MODEL_BYTES,
  MAX_MOBILE_PREVIEW_BYTES,
  MAX_MODEL_PREVIEW_BYTES,
  MAX_PREVIEW_BYTES,
  maxPreviewBytes,
  mediaFormat,
} from './media';

test('format selection is case insensitive and does not match inherited keys', () => {
  assert.deepEqual(mediaFormat('.MP4'), ['video', 'video/mp4']);
  assert.deepEqual(mediaFormat('OpUs'), ['audio', 'audio/ogg']);
  assert.deepEqual(mediaFormat('.GLB'), ['model', 'model/gltf-binary']);
  assert.deepEqual(mediaFormat('obj'), ['model', 'model/obj']);
  assert.deepEqual(mediaFormat('STL'), ['model', 'model/stl']);
  assert.deepEqual(mediaFormat('ply'), ['model', 'model/ply']);
  assert.deepEqual(mediaFormat('gltf'), ['model', 'model/gltf+json']);
  assert.equal(mediaFormat('constructor'), undefined);
  assert.equal(mediaFormat('html'), undefined);
});

test('metadata handles unknown durations, hours, counts, and per-transport limits', () => {
  assert.equal(formatTime(Infinity), '—');
  assert.equal(formatTime(NaN), '—');
  assert.equal(formatTime(-1), '—');
  assert.equal(formatTime(0), '0:00');
  assert.equal(formatTime(3661.9), '1:01:01');
  assert.equal(formatCount(42), '42');
  assert.equal(formatCount(12400), '12.4K');
  assert.equal(formatCount(2_500_000), '2.5M');
  assert.equal(maxPreviewBytes('video', 'web'), MAX_PREVIEW_BYTES);
  assert.equal(maxPreviewBytes('model', 'web'), MAX_MODEL_PREVIEW_BYTES);
  assert.equal(maxPreviewBytes('audio', 'frame'), MAX_MOBILE_PREVIEW_BYTES);
  assert.equal(maxPreviewBytes('model', 'frame'), MAX_MOBILE_MODEL_BYTES);
});

test('base64 round-trip works for empty, padded, and binary payloads', () => {
  for (const input of [
    new Uint8Array([]),
    new Uint8Array([0]),
    new Uint8Array([1, 2]),
    new Uint8Array([0, 127, 128, 255]),
    Uint8Array.from({ length: 1025 }, (_, i) => (i * 73) & 255),
  ]) {
    const encoded = bytesToBase64(input);
    const decoded = base64ToBytes(encoded);
    assert.deepEqual(decoded, input);
  }
});
