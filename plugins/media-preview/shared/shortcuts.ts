export const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export interface ShortcutKeyInput {
  key: string;
  code?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}

export type MediaShortcutCommand =
  | { type: 'toggle-play' }
  | { type: 'seek'; delta: number }
  | { type: 'seek-fraction'; fraction: number }
  | { type: 'frame-step'; direction: -1 | 1 }
  | { type: 'volume'; delta: number }
  | { type: 'toggle-mute' }
  | { type: 'toggle-fullscreen' }
  | { type: 'toggle-loop' }
  | { type: 'speed-step'; direction: -1 | 1 }
  | { type: 'speed-reset' };

export type ModelShortcutCommand =
  | { type: 'orbit'; yaw: number; pitch: number }
  | { type: 'zoom'; factor: number }
  | { type: 'reset-view' }
  | { type: 'toggle-wireframe' }
  | { type: 'toggle-grid' }
  | { type: 'toggle-auto-rotate' };

export function stepPlaybackSpeed(current: number, direction: -1 | 1): number {
  let idx = PLAYBACK_SPEEDS.indexOf(current as (typeof PLAYBACK_SPEEDS)[number]);
  if (idx < 0) {
    idx = PLAYBACK_SPEEDS.reduce(
      (best, speed, i) =>
        Math.abs(speed - current) < Math.abs(PLAYBACK_SPEEDS[best]! - current) ? i : best,
      0,
    );
  }
  const next = Math.max(0, Math.min(PLAYBACK_SPEEDS.length - 1, idx + direction));
  return PLAYBACK_SPEEDS[next]!;
}

export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 1;
  return Math.round(Math.max(0, Math.min(1, volume)) * 100) / 100;
}

export function resolveMediaShortcut(
  input: ShortcutKeyInput,
  kind: 'video' | 'audio',
): MediaShortcutCommand | null {
  if (input.isComposing || input.ctrlKey || input.altKey || input.metaKey) return null;
  const key = input.key;
  const shift = Boolean(input.shiftKey);

  if (!shift && (key === ' ' || key === 'Spacebar' || input.code === 'Space')) {
    return { type: 'toggle-play' };
  }

  const lower = key.length === 1 ? key.toLowerCase() : key;

  if (!shift && lower === 'k') return { type: 'toggle-play' };
  if (key === 'ArrowLeft') return { type: 'seek', delta: shift ? -30 : -5 };
  if (key === 'ArrowRight') return { type: 'seek', delta: shift ? 30 : 5 };
  if (!shift && lower === 'j') return { type: 'seek', delta: -10 };
  if (!shift && lower === 'l') return { type: 'seek', delta: 10 };
  if (key === 'ArrowUp' && !shift) return { type: 'volume', delta: 0.05 };
  if (key === 'ArrowDown' && !shift) return { type: 'volume', delta: -0.05 };
  if (!shift && lower === 'm') return { type: 'toggle-mute' };
  if (!shift && lower === 'f' && kind === 'video') return { type: 'toggle-fullscreen' };
  if (!shift && lower === 'r') return { type: 'toggle-loop' };

  if (key === '<' || (shift && key === ',') || (!shift && key === '[')) {
    return { type: 'speed-step', direction: -1 };
  }
  if (key === '>' || (shift && key === '.') || (!shift && key === ']')) {
    return { type: 'speed-step', direction: 1 };
  }
  if (!shift && (key === 'Backspace' || key === '\\')) {
    return { type: 'speed-reset' };
  }

  if (!shift && key === ',' && kind === 'video') {
    return { type: 'frame-step', direction: -1 };
  }
  if (!shift && key === '.' && kind === 'video') {
    return { type: 'frame-step', direction: 1 };
  }

  if (!shift && key.length === 1 && key >= '0' && key <= '9') {
    return { type: 'seek-fraction', fraction: Number(key) / 10 };
  }
  if (!shift && key === 'Home') return { type: 'seek-fraction', fraction: 0 };
  if (!shift && key === 'End') return { type: 'seek-fraction', fraction: 1 };

  return null;
}

export function resolveModelShortcut(input: ShortcutKeyInput): ModelShortcutCommand | null {
  if (input.isComposing || input.ctrlKey || input.altKey || input.metaKey) return null;
  const key = input.key;
  const shift = Boolean(input.shiftKey);

  if (key === 'ArrowLeft') return { type: 'orbit', yaw: -0.12, pitch: 0 };
  if (key === 'ArrowRight') return { type: 'orbit', yaw: 0.12, pitch: 0 };
  if (key === 'ArrowUp') return { type: 'orbit', yaw: 0, pitch: 0.12 };
  if (key === 'ArrowDown') return { type: 'orbit', yaw: 0, pitch: -0.12 };
  if (key === '+' || key === '=') return { type: 'zoom', factor: 0.85 };
  if (key === '-' || key === '_') return { type: 'zoom', factor: 1.15 };

  const lower = key.length === 1 ? key.toLowerCase() : key;
  if (!shift && (lower === 'r' || key === '0')) return { type: 'reset-view' };
  if (!shift && lower === 'w') return { type: 'toggle-wireframe' };
  if (!shift && lower === 'g') return { type: 'toggle-grid' };
  if (!shift && (key === ' ' || key === 'Spacebar' || input.code === 'Space')) {
    return { type: 'toggle-auto-rotate' };
  }

  return null;
}
