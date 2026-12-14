import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampVolume,
  resolveMediaShortcut,
  resolveModelShortcut,
  stepPlaybackSpeed,
} from './shortcuts';

test('resolveMediaShortcut maps standard playback keys for video and audio', () => {
  assert.deepEqual(resolveMediaShortcut({ key: ' ' }, 'video'), { type: 'toggle-play' });
  assert.deepEqual(resolveMediaShortcut({ key: 'k' }, 'audio'), { type: 'toggle-play' });
  assert.deepEqual(resolveMediaShortcut({ key: 'ArrowLeft' }, 'video'), {
    type: 'seek',
    delta: -5,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'ArrowRight' }, 'audio'), {
    type: 'seek',
    delta: 5,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'ArrowLeft', shiftKey: true }, 'video'), {
    type: 'seek',
    delta: -30,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'ArrowRight', shiftKey: true }, 'audio'), {
    type: 'seek',
    delta: 30,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'j' }, 'video'), { type: 'seek', delta: -10 });
  assert.deepEqual(resolveMediaShortcut({ key: 'l' }, 'audio'), { type: 'seek', delta: 10 });
  assert.deepEqual(resolveMediaShortcut({ key: 'ArrowUp' }, 'video'), {
    type: 'volume',
    delta: 0.05,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'ArrowDown' }, 'audio'), {
    type: 'volume',
    delta: -0.05,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'm' }, 'audio'), { type: 'toggle-mute' });
  assert.deepEqual(resolveMediaShortcut({ key: 'r' }, 'video'), { type: 'toggle-loop' });
  assert.deepEqual(resolveMediaShortcut({ key: '[' }, 'video'), {
    type: 'speed-step',
    direction: -1,
  });
  assert.deepEqual(resolveMediaShortcut({ key: ']' }, 'video'), {
    type: 'speed-step',
    direction: 1,
  });
  assert.deepEqual(resolveMediaShortcut({ key: '<', shiftKey: true }, 'audio'), {
    type: 'speed-step',
    direction: -1,
  });
  assert.deepEqual(resolveMediaShortcut({ key: '>', shiftKey: true }, 'audio'), {
    type: 'speed-step',
    direction: 1,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'Backspace' }, 'video'), { type: 'speed-reset' });
  assert.deepEqual(resolveMediaShortcut({ key: '0' }, 'video'), {
    type: 'seek-fraction',
    fraction: 0,
  });
  assert.deepEqual(resolveMediaShortcut({ key: '5' }, 'audio'), {
    type: 'seek-fraction',
    fraction: 0.5,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'Home' }, 'video'), {
    type: 'seek-fraction',
    fraction: 0,
  });
  assert.deepEqual(resolveMediaShortcut({ key: 'End' }, 'video'), {
    type: 'seek-fraction',
    fraction: 1,
  });
});

test('video-only shortcuts do not fire for audio', () => {
  assert.deepEqual(resolveMediaShortcut({ key: 'f' }, 'video'), { type: 'toggle-fullscreen' });
  assert.equal(resolveMediaShortcut({ key: 'f' }, 'audio'), null);
  assert.deepEqual(resolveMediaShortcut({ key: ',' }, 'video'), {
    type: 'frame-step',
    direction: -1,
  });
  assert.deepEqual(resolveMediaShortcut({ key: '.' }, 'video'), {
    type: 'frame-step',
    direction: 1,
  });
  assert.equal(resolveMediaShortcut({ key: ',' }, 'audio'), null);
  assert.equal(resolveMediaShortcut({ key: '.' }, 'audio'), null);
});

test('modifier keys and IME composition are ignored', () => {
  assert.equal(resolveMediaShortcut({ key: ' ', metaKey: true }, 'video'), null);
  assert.equal(resolveMediaShortcut({ key: 'k', ctrlKey: true }, 'video'), null);
  assert.equal(resolveMediaShortcut({ key: 'f', altKey: true }, 'video'), null);
  assert.equal(resolveMediaShortcut({ key: ' ', isComposing: true }, 'video'), null);
  assert.equal(resolveModelShortcut({ key: 'r', metaKey: true }), null);
});

test('stepPlaybackSpeed and clampVolume stay within valid bounds', () => {
  assert.equal(stepPlaybackSpeed(1, 1), 1.25);
  assert.equal(stepPlaybackSpeed(2, 1), 2);
  assert.equal(stepPlaybackSpeed(0.5, -1), 0.5);
  assert.equal(stepPlaybackSpeed(1.5, -1), 1.25);
  assert.equal(clampVolume(1.2), 1);
  assert.equal(clampVolume(-0.1), 0);
  assert.equal(clampVolume(0.3500000001), 0.35);
});

test('resolveModelShortcut maps 3D navigation and view toggles', () => {
  assert.deepEqual(resolveModelShortcut({ key: 'ArrowLeft' }), {
    type: 'orbit',
    yaw: -0.12,
    pitch: 0,
  });
  assert.deepEqual(resolveModelShortcut({ key: '+' }), { type: 'zoom', factor: 0.85 });
  assert.deepEqual(resolveModelShortcut({ key: '-' }), { type: 'zoom', factor: 1.15 });
  assert.deepEqual(resolveModelShortcut({ key: 'r' }), { type: 'reset-view' });
  assert.deepEqual(resolveModelShortcut({ key: 'w' }), { type: 'toggle-wireframe' });
  assert.deepEqual(resolveModelShortcut({ key: 'g' }), { type: 'toggle-grid' });
  assert.deepEqual(resolveModelShortcut({ key: ' ' }), { type: 'toggle-auto-rotate' });
});
