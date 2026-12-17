// The browser adapter is the only module that uses DOM elements or HTML frame markup.
// Native clients never mount the DOM components; no browser globals are evaluated at module load.
import { createElement, useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import { bytesToBase64, type MediaKind } from '../shared/media';
import type { ModelBounds, ModelMesh, ModelScene } from '../shared/model3d';
import {
  clampVolume,
  resolveMediaShortcut,
  resolveModelShortcut,
  type MediaShortcutCommand,
  type ModelShortcutCommand,
} from '../shared/shortcuts';

interface MediaElement {
  currentTime: number;
  duration: number;
  playbackRate: number;
  paused: boolean;
  ended: boolean;
  muted: boolean;
  volume: number;
  videoWidth?: number;
  videoHeight?: number;
  play(): Promise<void> | undefined;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  requestFullscreen?(): Promise<void>;
  webkitEnterFullscreen?(): void;
}

interface DomRectLike {
  width: number;
  height: number;
}

interface EventListenerOptionsLike {
  passive?: boolean;
  capture?: boolean;
}

interface DomElementLike {
  style: Record<string, string>;
  clientWidth: number;
  clientHeight: number;
  isConnected?: boolean;
  getBoundingClientRect(): DomRectLike;
  contains?(node: unknown): boolean;
  closest?(selector: string): unknown;
  matches?(selector: string): boolean;
  requestFullscreen?(): Promise<void>;
  addEventListener(
    event: string,
    listener: (e: any) => void,
    options?: EventListenerOptionsLike | boolean,
  ): void;
  removeEventListener(
    event: string,
    listener: (e: any) => void,
    options?: EventListenerOptionsLike | boolean,
  ): void;
  setPointerCapture?(pointerId: number): void;
  releasePointerCapture?(pointerId: number): void;
}

interface CanvasElementLike extends DomElementLike {
  width: number;
  height: number;
  getContext(type: string, options?: Record<string, unknown>): any;
}

declare const document: {
  hidden: boolean;
  activeElement?: any;
  fullscreenElement?: unknown;
  webkitFullscreenElement?: unknown;
  exitFullscreen?(): Promise<void>;
  webkitExitFullscreen?(): void;
  documentElement: { style: Record<string, unknown> };
  addEventListener(event: string, listener: (e?: any) => void): void;
  removeEventListener(event: string, listener: (e?: any) => void): void;
};

declare const window: {
  devicePixelRatio?: number;
  requestAnimationFrame(cb: (time: number) => void): number;
  cancelAnimationFrame(id: number): void;
  addEventListener(
    event: string,
    listener: (e?: any) => void,
    options?: EventListenerOptionsLike | boolean,
  ): void;
  removeEventListener(
    event: string,
    listener: (e?: any) => void,
    options?: EventListenerOptionsLike | boolean,
  ): void;
  ResizeObserver?: new (cb: () => void) => {
    observe(target: unknown): void;
    disconnect(): void;
  };
  IntersectionObserver?: new (
    cb: (entries: { isIntersecting: boolean }[]) => void,
    options?: { rootMargin?: string },
  ) => {
    observe(target: unknown): void;
    disconnect(): void;
  };
  Image: new () => {
    onload: (() => void) | null;
    onerror: (() => void) | null;
    src: string;
    naturalWidth: number;
    naturalHeight: number;
  };
};

export interface MediaPlaybackState {
  paused: boolean;
  muted: boolean;
  volume: number;
}

export interface MediaHandle {
  togglePlay(): void;
  seek(delta: number): void;
  seekToFraction(fraction: number): void;
  stepFrame(direction: -1 | 1): void;
  adjustVolume(delta: number): void;
  toggleMute(): void;
  toggleFullscreen(): void;
}

export interface ModelHandle {
  resetView(): void;
}

export interface ViewerTheme {
  colorScheme: 'light' | 'dark';
  surface0: string;
  surface1: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
}

export interface WebPlayerProps {
  url: string;
  kind: Exclude<MediaKind, 'model'>;
  mimeType: string;
  label: string;
  loop: boolean;
  rate: number;
  colorScheme: 'light' | 'dark';
  backgroundColor: string;
  controlsRef: { current: MediaHandle | null };
  shortcutsEnabled?: boolean;
  osdText?: string | null;
  onReady(info: { duration: number; width: number; height: number }): void;
  onPlaybackStateChange?(state: MediaPlaybackState): void;
  onShortcutCommand?(command: MediaShortcutCommand): void;
  onError(): void;
}

export interface WebModelViewerProps {
  scene: ModelScene;
  label: string;
  wireframe: boolean;
  showGrid: boolean;
  autoRotate: boolean;
  viewerTheme: ViewerTheme;
  controlsRef: { current: ModelHandle | null };
  shortcutsEnabled?: boolean;
  onShortcutCommand?(command: ModelShortcutCommand): void;
  onReady(): void;
  onError(reason: 'webgl' | 'render'): void;
}

function isEditableElement(target: any): boolean {
  if (!target || typeof target !== 'object') return false;
  const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (typeof target.closest === 'function') {
    if (
      target.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="textbox"]',
      )
    ) {
      return true;
    }
  }
  return false;
}

function isBlockedByOverlay(target: any, container: DomElementLike): boolean {
  if (!target || typeof target.closest !== 'function') return false;
  const dialog = target.closest('[role="dialog"], [aria-modal="true"]');
  if (!dialog) return false;
  if (
    typeof container.closest === 'function' &&
    container.closest('[role="dialog"], [aria-modal="true"]') === dialog
  ) {
    return false;
  }
  return true;
}

function isFocusInOtherMediaPreview(target: any, container: DomElementLike): boolean {
  if (!target || typeof target.closest !== 'function') return false;
  const root = target.closest('[data-media-preview-root="true"]');
  return Boolean(root && root !== container && !container.contains?.(root));
}

function isContainerVisible(container: DomElementLike): boolean {
  if (container.isConnected === false) return false;
  const rect = container.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isKeyboardFocusedControl(
  target: any,
  container: DomElementLike,
  selfEl: unknown,
): boolean {
  if (!target || target === selfEl || target === container) return false;
  if (typeof target.closest !== 'function') return false;
  const interactive = target.closest('button, [role="button"], a[href], summary');
  if (!interactive || interactive === selfEl || interactive === container) return false;
  if (typeof interactive.matches === 'function') {
    try {
      return interactive.matches(':focus-visible');
    } catch {
      return false;
    }
  }
  return false;
}

export function createMediaObjectUrl(chunks: readonly Uint8Array[], mimeType: string): string {
  if (Platform.OS !== 'web') {
    throw new Error('Object URLs are only supported on web');
  }
  const BlobCtor = (
    globalThis as unknown as {
      Blob?: new (parts: readonly Uint8Array[], options?: { type?: string }) => unknown;
    }
  ).Blob;
  const UrlApi = (
    globalThis as unknown as {
      URL?: { createObjectURL?: (blob: unknown) => string };
    }
  ).URL;
  if (typeof BlobCtor !== 'function' || typeof UrlApi?.createObjectURL !== 'function') {
    throw new Error('Browser Blob URL API is unavailable');
  }
  return UrlApi.createObjectURL(new BlobCtor(chunks, { type: mimeType }));
}

export function revokeMediaObjectUrl(url: string): void {
  if (Platform.OS !== 'web') return;
  const UrlApi = (
    globalThis as unknown as {
      URL?: { revokeObjectURL?: (value: string) => void };
    }
  ).URL;
  UrlApi?.revokeObjectURL?.(url);
}

export function WebPlayer(props: WebPlayerProps) {
  if (Platform.OS !== 'web') return null;
  return createElement(BrowserPlayer, props);
}

function BrowserPlayer({
  url,
  kind,
  mimeType,
  label,
  loop,
  rate,
  colorScheme,
  backgroundColor,
  controlsRef,
  shortcutsEnabled = true,
  osdText,
  onReady,
  onPlaybackStateChange,
  onShortcutCommand,
  onError,
}: WebPlayerProps) {
  const containerRef = useRef<DomElementLike | null>(null);
  const ref = useRef<MediaElement | null>(null);
  const callbacksRef = useRef({
    shortcutsEnabled,
    onPlaybackStateChange,
    onShortcutCommand,
    kind,
  });
  callbacksRef.current = {
    shortcutsEnabled,
    onPlaybackStateChange,
    onShortcutCommand,
    kind,
  };

  useEffect(() => {
    const media = ref.current;
    const container = containerRef.current;
    if (!media || !container) return;

    const emitState = () => {
      callbacksRef.current.onPlaybackStateChange?.({
        paused: Boolean(media.paused || media.ended),
        muted: Boolean(media.muted || media.volume === 0),
        volume: clampVolume(media.volume),
      });
    };

    const handle: MediaHandle = {
      togglePlay() {
        if (media.paused || media.ended) {
          const maybePromise = media.play();
          if (maybePromise && typeof maybePromise.catch === 'function') {
            maybePromise.catch(() => {});
          }
        } else {
          media.pause();
        }
      },
      seek(delta) {
        if (Number.isFinite(media.duration)) {
          media.currentTime = Math.max(0, Math.min(media.duration, media.currentTime + delta));
        }
      },
      seekToFraction(fraction) {
        if (Number.isFinite(media.duration)) {
          const clamped = Math.max(0, Math.min(1, fraction));
          media.currentTime = Math.max(0, Math.min(media.duration, media.duration * clamped));
        }
      },
      stepFrame(direction) {
        if (callbacksRef.current.kind !== 'video' || !Number.isFinite(media.duration)) return;
        if (!media.paused) media.pause();
        media.currentTime = Math.max(
          0,
          Math.min(media.duration, media.currentTime + direction * (1 / 30)),
        );
      },
      adjustVolume(delta) {
        const base = media.muted && delta > 0 ? 0 : media.volume;
        const next = clampVolume(base + delta);
        if (delta > 0 && media.muted) media.muted = false;
        media.volume = next;
        if (next === 0) media.muted = true;
        emitState();
      },
      toggleMute() {
        if (media.muted || media.volume === 0) {
          media.muted = false;
          if (media.volume === 0) media.volume = 0.5;
        } else {
          media.muted = true;
        }
        emitState();
      },
      toggleFullscreen() {
        if (callbacksRef.current.kind !== 'video') return;
        const activeFs = document.fullscreenElement || document.webkitFullscreenElement;
        if (activeFs) {
          const p = document.exitFullscreen?.();
          if (p && typeof p.catch === 'function') p.catch(() => {});
          else document.webkitExitFullscreen?.();
          return;
        }
        const req = container.requestFullscreen?.() ?? media.requestFullscreen?.();
        if (req && typeof req.catch === 'function') {
          req.catch(() => {
            try {
              media.webkitEnterFullscreen?.();
            } catch {
              // Ignore unsupported fullscreen errors.
            }
          });
        } else if (typeof media.webkitEnterFullscreen === 'function') {
          try {
            media.webkitEnterFullscreen();
          } catch {
            // Ignore unsupported fullscreen errors.
          }
        }
      },
    };
    controlsRef.current = handle;

    let swallowSpaceKeyup = false;
    const onKeyDown = (e: any) => {
      if (!callbacksRef.current.shortcutsEnabled) return;
      if (e.defaultPrevented) return;
      if (!isContainerVisible(container)) return;
      const active = document.activeElement ?? e.target;
      if (isEditableElement(e.target) || isEditableElement(active)) return;
      if (isBlockedByOverlay(e.target, container) || isBlockedByOverlay(active, container)) return;
      if (
        isFocusInOtherMediaPreview(e.target, container) ||
        isFocusInOtherMediaPreview(active, container)
      ) {
        return;
      }

      const cmd = resolveMediaShortcut(e, callbacksRef.current.kind);
      if (!cmd) return;

      if (
        cmd.type === 'toggle-play' &&
        (e.key === ' ' || e.key === 'Spacebar' || e.code === 'Space') &&
        (isKeyboardFocusedControl(e.target, container, media) ||
          isKeyboardFocusedControl(active, container, media))
      ) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();
      if (e.key === ' ' || e.key === 'Spacebar' || e.code === 'Space') {
        swallowSpaceKeyup = true;
      }
      callbacksRef.current.onShortcutCommand?.(cmd);
    };

    const onKeyUp = (e: any) => {
      if (!swallowSpaceKeyup) return;
      if (e.key === ' ' || e.key === 'Spacebar' || e.code === 'Space') {
        swallowSpaceKeyup = false;
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const hide = () => {
      if (document.hidden) media.pause();
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    window.addEventListener('keyup', onKeyUp, { capture: true });
    document.addEventListener('visibilitychange', hide);
    return () => {
      controlsRef.current = null;
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('keyup', onKeyUp, { capture: true });
      document.removeEventListener('visibilitychange', hide);
      media.pause();
      // React removes the source together with this element. Do not load() here:
      // doing so can restart a pending resource fetch during teardown.
      media.removeAttribute('src');
    };
  }, [controlsRef]);

  useEffect(() => {
    if (ref.current) ref.current.playbackRate = rate;
  }, [rate]);

  return createElement(
    'div',
    {
      ref: containerRef,
      'data-media-preview-root': 'true',
      style: {
        width: '100%',
        height: kind === 'video' ? '100%' : 'auto',
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor,
        borderRadius: 6,
      },
    },
    createElement(
      kind,
      {
        ref,
        controls: true,
        autoPlay: false,
        playsInline: true,
        preload: 'metadata',
        loop,
        'aria-label': label,
        'data-testid': 'media-player',
        style: {
          width: '100%',
          maxHeight: '100%',
          minHeight: kind === 'audio' ? 54 : 0,
          objectFit: 'contain',
          colorScheme,
          backgroundColor,
          borderRadius: 6,
        },
        onError,
        onPlay: () => {
          const m = ref.current;
          if (m)
            onPlaybackStateChange?.({
              paused: false,
              muted: Boolean(m.muted || m.volume === 0),
              volume: clampVolume(m.volume),
            });
        },
        onPause: () => {
          const m = ref.current;
          if (m)
            onPlaybackStateChange?.({
              paused: true,
              muted: Boolean(m.muted || m.volume === 0),
              volume: clampVolume(m.volume),
            });
        },
        onEnded: () => {
          const m = ref.current;
          if (m)
            onPlaybackStateChange?.({
              paused: true,
              muted: Boolean(m.muted || m.volume === 0),
              volume: clampVolume(m.volume),
            });
        },
        onVolumeChange: () => {
          const m = ref.current;
          if (m)
            onPlaybackStateChange?.({
              paused: Boolean(m.paused || m.ended),
              muted: Boolean(m.muted || m.volume === 0),
              volume: clampVolume(m.volume),
            });
        },
        onLoadedMetadata: () => {
          const media = ref.current;
          if (media) {
            onPlaybackStateChange?.({
              paused: Boolean(media.paused || media.ended),
              muted: Boolean(media.muted || media.volume === 0),
              volume: clampVolume(media.volume),
            });
            onReady({
              duration: media.duration,
              width: media.videoWidth ?? 0,
              height: media.videoHeight ?? 0,
            });
          }
        },
      },
      createElement('source', { src: url, type: mimeType, onError }),
    ),
    osdText
      ? createElement(
          'div',
          {
            role: 'status',
            'aria-live': 'polite',
            'data-testid': 'media-osd',
            style: {
              position: 'absolute',
              ...(kind === 'audio'
                ? { bottom: 'calc(100% + 8px)', left: 0 }
                : { top: 12, left: 12 }),
              padding: '6px 11px',
              borderRadius: 8,
              backgroundColor: 'rgba(15, 18, 24, 0.78)',
              color: '#f8fafc',
              fontSize: 13,
              fontWeight: 600,
              fontFamily: 'system-ui, -apple-system, sans-serif',
              letterSpacing: '0.01em',
              pointerEvents: 'none',
              userSelect: 'none',
              zIndex: 10,
              boxShadow: '0 4px 14px rgba(0, 0, 0, 0.28)',
            },
          },
          osdText,
        )
      : null,
  );
}

// ---------------------------------------------------------------------------
// Shared WebGL math, shaders, and color helpers
// ---------------------------------------------------------------------------
function parseHexColor(hex: string, fallback: [number, number, number]): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0]! + clean[0]!, 16);
    const g = Number.parseInt(clean[1]! + clean[1]!, 16);
    const b = Number.parseInt(clean[2]! + clean[2]!, 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r / 255, g / 255, b / 255];
    }
  } else if (clean.length >= 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r / 255, g / 255, b / 255];
    }
  }
  return fallback;
}

const MESH_VERTEX_SHADER = `
attribute vec3 aPos;
attribute vec3 aNorm;
attribute vec2 aUv;
attribute vec4 aCol;
uniform mat4 uMvp;
uniform float uHasColor;
uniform float uPointSize;
varying vec3 vPos;
varying vec3 vNorm;
varying vec2 vUv;
varying vec4 vCol;
void main() {
  vPos = aPos;
  vNorm = aNorm;
  vUv = aUv;
  vCol = mix(vec4(1.0), aCol, uHasColor);
  gl_Position = uMvp * vec4(aPos, 1.0);
  gl_PointSize = uPointSize;
}
`;

const MESH_FRAGMENT_SHADER = `
precision mediump float;
uniform vec4 uBaseColor;
uniform vec3 uEmissive;
uniform float uRoughness;
uniform float uMetallic;
uniform float uHasTex;
uniform float uUnlit;
uniform float uAlphaCutoff;
uniform vec3 uCamPos;
uniform float uIsDark;
uniform sampler2D uTex;
varying vec3 vPos;
varying vec3 vNorm;
varying vec2 vUv;
varying vec4 vCol;
void main() {
  vec4 albedo = uBaseColor * vCol;
  if (uHasTex > 0.5) {
    albedo *= texture2D(uTex, vUv);
  }
  if (uAlphaCutoff > 0.0 && albedo.a < uAlphaCutoff) {
    discard;
  }
  if (uUnlit > 0.5) {
    gl_FragColor = vec4(albedo.rgb + uEmissive, albedo.a);
    return;
  }
  vec3 N = normalize(vNorm);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(uCamPos - vPos);
  vec3 L1 = normalize(vec3(0.65, 0.85, 0.72));
  vec3 L2 = normalize(vec3(-0.75, 0.35, 0.45));
  vec3 L3 = normalize(vec3(-0.25, 0.6, -0.85));

  float diff1 = max(dot(N, L1), 0.0);
  float diff2 = max(dot(N, L2), 0.0);
  float diff3 = max(dot(N, L3), 0.0);

  vec3 H1 = normalize(L1 + V);
  float shininess = mix(96.0, 10.0, clamp(uRoughness, 0.05, 1.0));
  float spec1 = pow(max(dot(N, H1), 0.0), shininess) * mix(0.65, 0.08, clamp(uRoughness, 0.0, 1.0));
  vec3 specCol = mix(vec3(1.0), albedo.rgb, clamp(uMetallic, 0.0, 1.0));

  float hemi = 0.5 + 0.5 * N.y;
  vec3 skyCol = uIsDark > 0.5 ? vec3(0.32, 0.36, 0.44) : vec3(0.42, 0.46, 0.54);
  vec3 groundCol = uIsDark > 0.5 ? vec3(0.14, 0.15, 0.18) : vec3(0.24, 0.24, 0.27);
  vec3 ambient = mix(groundCol, skyCol, hemi) * albedo.rgb;

  vec3 diffuseColor = albedo.rgb * (1.0 - clamp(uMetallic, 0.0, 1.0) * 0.45);
  vec3 lighting = ambient
    + diffuseColor * (diff1 * vec3(0.95, 0.94, 0.91) + diff2 * vec3(0.35, 0.42, 0.52) + diff3 * vec3(0.28, 0.30, 0.36))
    + specCol * spec1
    + uEmissive;

  gl_FragColor = vec4(clamp(lighting, 0.0, 1.0), albedo.a);
}
`;

function mat4Perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad * 0.5);
  const nf = 1 / (near - far);
  const out = new Float32Array(16);
  out[0] = f / Math.max(aspect, 0.001);
  out[5] = f;
  out[10] = (far + near) * nf;
  out[11] = -1;
  out[14] = 2 * far * near * nf;
  return out;
}

function mat4LookAt(
  eye: [number, number, number],
  target: [number, number, number],
  up: [number, number, number],
): Float32Array {
  let zx = eye[0] - target[0],
    zy = eye[1] - target[1],
    zz = eye[2] - target[2];
  let len = Math.hypot(zx, zy, zz) || 1;
  zx /= len;
  zy /= len;
  zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz) || 1;
  xx /= len;
  xy /= len;
  xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const out = new Float32Array(16);
  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

function mat4Mul(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4]!,
      b1 = b[col * 4 + 1]!,
      b2 = b[col * 4 + 2]!,
      b3 = b[col * 4 + 3]!;
    out[col * 4] = a[0]! * b0 + a[4]! * b1 + a[8]! * b2 + a[12]! * b3;
    out[col * 4 + 1] = a[1]! * b0 + a[5]! * b1 + a[9]! * b2 + a[13]! * b3;
    out[col * 4 + 2] = a[2]! * b0 + a[6]! * b1 + a[10]! * b2 + a[14]! * b3;
    out[col * 4 + 3] = a[3]! * b0 + a[7]! * b1 + a[11]! * b2 + a[15]! * b3;
  }
  return out;
}

function buildWireframeIndices(vertexCount: number, indices: Uint32Array | null): Uint32Array {
  const triCount = Math.floor((indices ? indices.length : vertexCount) / 3);
  const out = new Uint32Array(triCount * 6);
  for (let i = 0; i < triCount; i++) {
    const a = indices ? indices[i * 3]! : i * 3;
    const b = indices ? indices[i * 3 + 1]! : i * 3 + 1;
    const c = indices ? indices[i * 3 + 2]! : i * 3 + 2;
    const o = i * 6;
    out[o] = a;
    out[o + 1] = b;
    out[o + 2] = b;
    out[o + 3] = c;
    out[o + 4] = c;
    out[o + 5] = a;
  }
  return out;
}

function buildGridGeometry(bounds: ModelBounds, isDark: boolean) {
  const half = Math.max(bounds.radius * 1.4, 0.5);
  const divisions = 10;
  const step = (half * 2) / divisions;
  const y = bounds.min[1];
  const cx = bounds.center[0];
  const cz = bounds.center[2];
  const pos: number[] = [];
  const col: number[] = [];
  const major = isDark ? [0.34, 0.37, 0.42, 0.65] : [0.55, 0.58, 0.64, 0.55];
  const minor = isDark ? [0.24, 0.27, 0.31, 0.45] : [0.74, 0.77, 0.81, 0.45];
  const xAxis = isDark ? [0.78, 0.34, 0.34, 0.75] : [0.78, 0.25, 0.25, 0.65];
  const zAxis = isDark ? [0.34, 0.56, 0.86, 0.75] : [0.22, 0.45, 0.82, 0.65];

  for (let i = 0; i <= divisions; i++) {
    const d = -half + i * step;
    const isCenter = i === divisions / 2;
    const cZ = isCenter ? zAxis : i === 0 || i === divisions ? major : minor;
    pos.push(cx + d, y, cz - half, cx + d, y, cz + half);
    col.push(...cZ, ...cZ);

    const cX = isCenter ? xAxis : i === 0 || i === divisions ? major : minor;
    pos.push(cx - half, y, cz + d, cx + half, y, cz + d);
    col.push(...cX, ...cX);
  }
  return { positions: new Float32Array(pos), colors: new Float32Array(col) };
}

function deindexMesh(mesh: ModelMesh): {
  positions: Float32Array;
  normals: Float32Array | null;
  uvs: Float32Array | null;
  colors: Float32Array | null;
} {
  if (!mesh.indices) {
    return {
      positions: mesh.positions,
      normals: mesh.normals,
      uvs: mesh.uvs,
      colors: mesh.colors,
    };
  }
  const n = mesh.indices.length;
  const positions = new Float32Array(n * 3);
  const normals = mesh.normals ? new Float32Array(n * 3) : null;
  const uvs = mesh.uvs ? new Float32Array(n * 2) : null;
  const colors = mesh.colors ? new Float32Array(n * 4) : null;
  for (let i = 0; i < n; i++) {
    const idx = mesh.indices[i]!;
    positions[i * 3] = mesh.positions[idx * 3]!;
    positions[i * 3 + 1] = mesh.positions[idx * 3 + 1]!;
    positions[i * 3 + 2] = mesh.positions[idx * 3 + 2]!;
    if (normals && mesh.normals) {
      normals[i * 3] = mesh.normals[idx * 3]!;
      normals[i * 3 + 1] = mesh.normals[idx * 3 + 1]!;
      normals[i * 3 + 2] = mesh.normals[idx * 3 + 2]!;
    }
    if (uvs && mesh.uvs) {
      uvs[i * 2] = mesh.uvs[idx * 2]!;
      uvs[i * 2 + 1] = mesh.uvs[idx * 2 + 1]!;
    }
    if (colors && mesh.colors) {
      colors[i * 4] = mesh.colors[idx * 4]!;
      colors[i * 4 + 1] = mesh.colors[idx * 4 + 1]!;
      colors[i * 4 + 2] = mesh.colors[idx * 4 + 2]!;
      colors[i * 4 + 3] = mesh.colors[idx * 4 + 3]!;
    }
  }
  return { positions, normals, uvs, colors };
}

export function WebModelViewer(props: WebModelViewerProps) {
  if (Platform.OS !== 'web') return null;
  return createElement(BrowserModelViewer, props);
}

function BrowserModelViewer({
  scene,
  label,
  wireframe,
  showGrid,
  autoRotate,
  viewerTheme,
  controlsRef,
  shortcutsEnabled = true,
  onShortcutCommand,
  onReady,
  onError,
}: WebModelViewerProps) {
  const containerRef = useRef<DomElementLike | null>(null);
  const canvasRef = useRef<CanvasElementLike | null>(null);
  const stateRef = useRef({
    wireframe,
    showGrid,
    autoRotate,
    viewerTheme,
    shortcutsEnabled,
    onShortcutCommand,
    requestRender: () => {},
  });
  stateRef.current.wireframe = wireframe;
  stateRef.current.showGrid = showGrid;
  stateRef.current.autoRotate = autoRotate;
  stateRef.current.viewerTheme = viewerTheme;
  stateRef.current.shortcutsEnabled = shortcutsEnabled;
  stateRef.current.onShortcutCommand = onShortcutCommand;

  useEffect(() => {
    stateRef.current.requestRender();
  }, [wireframe, showGrid, autoRotate, viewerTheme]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const gl =
      canvas.getContext('webgl2', {
        antialias: true,
        alpha: false,
        preserveDrawingBuffer: false,
      }) ||
      canvas.getContext('webgl', { antialias: true, alpha: false, preserveDrawingBuffer: false });
    if (!gl) {
      onError('webgl');
      return;
    }

    const isWebGL2 =
      typeof gl.VERTEX_ARRAY_BINDING === 'number' && typeof gl.drawElementsInstanced === 'function';
    const hasUint32Indices = isWebGL2 || Boolean(gl.getExtension('OES_element_index_uint'));

    const compileShader = (type: number, source: string) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };

    const vs = compileShader(gl.VERTEX_SHADER, MESH_VERTEX_SHADER);
    const fs = compileShader(gl.FRAGMENT_SHADER, MESH_FRAGMENT_SHADER);
    const program = vs && fs ? gl.createProgram() : null;
    if (!vs || !fs || !program) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      onError('render');
      return;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      onError('render');
      return;
    }

    const loc = {
      aPos: gl.getAttribLocation(program, 'aPos'),
      aNorm: gl.getAttribLocation(program, 'aNorm'),
      aUv: gl.getAttribLocation(program, 'aUv'),
      aCol: gl.getAttribLocation(program, 'aCol'),
      uMvp: gl.getUniformLocation(program, 'uMvp'),
      uHasColor: gl.getUniformLocation(program, 'uHasColor'),
      uPointSize: gl.getUniformLocation(program, 'uPointSize'),
      uBaseColor: gl.getUniformLocation(program, 'uBaseColor'),
      uEmissive: gl.getUniformLocation(program, 'uEmissive'),
      uRoughness: gl.getUniformLocation(program, 'uRoughness'),
      uMetallic: gl.getUniformLocation(program, 'uMetallic'),
      uHasTex: gl.getUniformLocation(program, 'uHasTex'),
      uUnlit: gl.getUniformLocation(program, 'uUnlit'),
      uAlphaCutoff: gl.getUniformLocation(program, 'uAlphaCutoff'),
      uCamPos: gl.getUniformLocation(program, 'uCamPos'),
      uIsDark: gl.getUniformLocation(program, 'uIsDark'),
      uTex: gl.getUniformLocation(program, 'uTex'),
    };

    const buffers: unknown[] = [];
    const textures: (unknown | null)[] = [];
    const createBuf = (target: number, data: ArrayBufferView) => {
      const b = gl.createBuffer();
      gl.bindBuffer(target, b);
      gl.bufferData(target, data, gl.STATIC_DRAW);
      buffers.push(b);
      return b;
    };

    // Upload textures asynchronously from data URIs (no network requests).
    let disposed = false;
    const whiteTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, whiteTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([255, 255, 255, 255]),
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const gpuMeshes = scene.meshes.map((mesh) => {
      const maxIndex = mesh.indices ? mesh.indices.reduce((m, v) => (v > m ? v : m), 0) : 0;
      const canIndex = Boolean(mesh.indices) && (hasUint32Indices || maxIndex <= 65535);
      const geom = canIndex
        ? {
            positions: mesh.positions,
            normals: mesh.normals,
            uvs: mesh.uvs,
            colors: mesh.colors,
          }
        : deindexMesh(mesh);
      const vCount = Math.floor(geom.positions.length / 3);
      const posBuf = createBuf(gl.ARRAY_BUFFER, geom.positions);
      const normBuf = geom.normals ? createBuf(gl.ARRAY_BUFFER, geom.normals) : null;
      const uvBuf = geom.uvs ? createBuf(gl.ARRAY_BUFFER, geom.uvs) : null;
      const colBuf = geom.colors ? createBuf(gl.ARRAY_BUFFER, geom.colors) : null;

      let idxBuf: unknown = null;
      let idxType = gl.UNSIGNED_SHORT;
      let drawCount = vCount;
      if (canIndex && mesh.indices) {
        if (maxIndex <= 65535) {
          idxBuf = createBuf(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(mesh.indices));
          idxType = gl.UNSIGNED_SHORT;
        } else {
          idxBuf = createBuf(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
          idxType = gl.UNSIGNED_INT;
        }
        drawCount = mesh.indices.length;
      }

      let wireBuf: unknown = null;
      let wireType = gl.UNSIGNED_SHORT;
      let wireCount = 0;
      if (mesh.mode === 'triangles' && vCount > 0) {
        const wireIndices = buildWireframeIndices(vCount, canIndex ? mesh.indices : null);
        if (wireIndices.length > 0 && (hasUint32Indices || vCount <= 65535)) {
          if (vCount <= 65535) {
            wireBuf = createBuf(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(wireIndices));
            wireType = gl.UNSIGNED_SHORT;
          } else {
            wireBuf = createBuf(gl.ELEMENT_ARRAY_BUFFER, wireIndices);
            wireType = gl.UNSIGNED_INT;
          }
          wireCount = wireIndices.length;
        }
      }

      return {
        mesh,
        posBuf,
        normBuf,
        uvBuf,
        colBuf,
        idxBuf,
        idxType,
        drawCount,
        wireBuf,
        wireType,
        wireCount,
      };
    });

    // Grid buffers for dark & light theme
    const gridDark = buildGridGeometry(scene.bounds, true);
    const gridLight = buildGridGeometry(scene.bounds, false);
    const gridPosBuf = createBuf(gl.ARRAY_BUFFER, gridDark.positions);
    const gridColDarkBuf = createBuf(gl.ARRAY_BUFFER, gridDark.colors);
    const gridColLightBuf = createBuf(gl.ARRAY_BUFFER, gridLight.colors);
    const gridVertCount = Math.floor(gridDark.positions.length / 3);

    const { center, radius } = scene.bounds;
    const computeFitDistance = () => {
      const rect = container.getBoundingClientRect();
      const aspect = Math.max(rect.width, 1) / Math.max(rect.height, 1);
      const tanHalfY = Math.tan((22.5 * Math.PI) / 180);
      const tanHalfMin = Math.min(tanHalfY, tanHalfY * Math.max(aspect, 0.25));
      return (radius / tanHalfMin) * 1.25;
    };
    const cam = {
      yaw: 0.65,
      pitch: 0.38,
      dist: computeFitDistance(),
      target: [center[0], center[1], center[2]] as [number, number, number],
    };

    const resetCamera = () => {
      cam.yaw = 0.65;
      cam.pitch = 0.38;
      cam.dist = computeFitDistance();
      cam.target = [center[0], center[1], center[2]];
      schedule();
    };
    controlsRef.current = { resetView: resetCamera };

    let rafId = 0;
    let lastTime = 0;
    let visible = !document.hidden;
    let contentSkipped = false;

    const resize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
    };

    const drawFrame = (now: number) => {
      rafId = 0;
      if (disposed) return;
      const {
        wireframe: wire,
        showGrid: grid,
        autoRotate: rotate,
        viewerTheme: vt,
      } = stateRef.current;

      if (rotate && visible && !contentSkipped) {
        const dt = lastTime ? Math.min((now - lastTime) / 1000, 0.1) : 0;
        cam.yaw += dt * 0.45;
      }
      lastTime = now;

      resize();
      const w = canvas.width;
      const h = canvas.height;
      gl.viewport(0, 0, w, h);

      const isDark = vt.colorScheme === 'dark';
      const bg = parseHexColor(
        vt.surface1 || vt.surface0,
        isDark ? [0.11, 0.13, 0.15] : [0.96, 0.96, 0.97],
      );
      gl.clearColor(bg[0], bg[1], bg[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);

      const cosP = Math.cos(cam.pitch);
      const eye: [number, number, number] = [
        cam.target[0] + cam.dist * cosP * Math.sin(cam.yaw),
        cam.target[1] + cam.dist * Math.sin(cam.pitch),
        cam.target[2] + cam.dist * cosP * Math.cos(cam.yaw),
      ];
      const near = Math.max(cam.dist * 0.008, radius * 0.001);
      const far = Math.max(cam.dist + radius * 12, radius * 24);
      const proj = mat4Perspective((45 * Math.PI) / 180, w / Math.max(h, 1), near, far);
      const view = mat4LookAt(eye, cam.target, [0, 1, 0]);
      const mvp = mat4Mul(proj, view);

      gl.useProgram(program);
      gl.uniformMatrix4fv(loc.uMvp, false, mvp);
      gl.uniform3f(loc.uCamPos, eye[0], eye[1], eye[2]);
      gl.uniform1f(loc.uIsDark, isDark ? 1 : 0);
      gl.uniform1f(loc.uPointSize, 3.0);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(loc.uTex, 0);

      // Draw ground grid
      if (grid && gridVertCount > 0) {
        gl.disable(gl.CULL_FACE);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.bindBuffer(gl.ARRAY_BUFFER, gridPosBuf);
        gl.enableVertexAttribArray(loc.aPos);
        gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);
        if (loc.aNorm >= 0) {
          gl.disableVertexAttribArray(loc.aNorm);
          gl.vertexAttrib3f(loc.aNorm, 0, 1, 0);
        }
        if (loc.aUv >= 0) {
          gl.disableVertexAttribArray(loc.aUv);
          gl.vertexAttrib2f(loc.aUv, 0, 0);
        }
        if (loc.aCol >= 0) {
          gl.bindBuffer(gl.ARRAY_BUFFER, isDark ? gridColDarkBuf : gridColLightBuf);
          gl.enableVertexAttribArray(loc.aCol);
          gl.vertexAttribPointer(loc.aCol, 4, gl.FLOAT, false, 0, 0);
        }
        gl.uniform1f(loc.uHasColor, 1);
        gl.uniform1f(loc.uHasTex, 0);
        gl.uniform1f(loc.uUnlit, 1);
        gl.uniform1f(loc.uAlphaCutoff, 0);
        gl.uniform4f(loc.uBaseColor, 1, 1, 1, 1);
        gl.uniform3f(loc.uEmissive, 0, 0, 0);
        gl.drawArrays(gl.LINES, 0, gridVertCount);
        gl.disable(gl.BLEND);
      }

      const drawPass = (transparent: boolean) => {
        if (transparent) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
          gl.depthMask(false);
        } else {
          gl.disable(gl.BLEND);
          gl.depthMask(true);
        }

        for (const item of gpuMeshes) {
          const isBlend = item.mesh.alphaMode === 'BLEND';
          if (isBlend !== transparent) continue;

          if (item.mesh.doubleSided || item.mesh.mode !== 'triangles') {
            gl.disable(gl.CULL_FACE);
          } else {
            gl.enable(gl.CULL_FACE);
            gl.cullFace(gl.BACK);
          }

          gl.bindBuffer(gl.ARRAY_BUFFER, item.posBuf);
          gl.enableVertexAttribArray(loc.aPos);
          gl.vertexAttribPointer(loc.aPos, 3, gl.FLOAT, false, 0, 0);

          if (loc.aNorm >= 0) {
            if (item.normBuf) {
              gl.bindBuffer(gl.ARRAY_BUFFER, item.normBuf);
              gl.enableVertexAttribArray(loc.aNorm);
              gl.vertexAttribPointer(loc.aNorm, 3, gl.FLOAT, false, 0, 0);
            } else {
              gl.disableVertexAttribArray(loc.aNorm);
              gl.vertexAttrib3f(loc.aNorm, 0, 1, 0);
            }
          }

          if (loc.aUv >= 0) {
            if (item.uvBuf) {
              gl.bindBuffer(gl.ARRAY_BUFFER, item.uvBuf);
              gl.enableVertexAttribArray(loc.aUv);
              gl.vertexAttribPointer(loc.aUv, 2, gl.FLOAT, false, 0, 0);
            } else {
              gl.disableVertexAttribArray(loc.aUv);
              gl.vertexAttrib2f(loc.aUv, 0, 0);
            }
          }

          if (loc.aCol >= 0) {
            if (item.colBuf) {
              gl.bindBuffer(gl.ARRAY_BUFFER, item.colBuf);
              gl.enableVertexAttribArray(loc.aCol);
              gl.vertexAttribPointer(loc.aCol, 4, gl.FLOAT, false, 0, 0);
              gl.uniform1f(loc.uHasColor, 1);
            } else {
              gl.disableVertexAttribArray(loc.aCol);
              gl.vertexAttrib4f(loc.aCol, 1, 1, 1, 1);
              gl.uniform1f(loc.uHasColor, 0);
            }
          }

          const tex = item.mesh.textureIndex !== null ? textures[item.mesh.textureIndex] : null;
          gl.bindTexture(gl.TEXTURE_2D, tex || whiteTex);
          gl.uniform1f(loc.uHasTex, tex && item.uvBuf ? 1 : 0);
          gl.uniform1f(loc.uUnlit, item.mesh.mode === 'triangles' ? 0 : 1);
          gl.uniform1f(
            loc.uAlphaCutoff,
            item.mesh.alphaMode === 'MASK' ? item.mesh.alphaCutoff : 0,
          );
          gl.uniform4f(
            loc.uBaseColor,
            item.mesh.baseColor[0],
            item.mesh.baseColor[1],
            item.mesh.baseColor[2],
            item.mesh.baseColor[3],
          );
          gl.uniform3f(
            loc.uEmissive,
            item.mesh.emissive[0],
            item.mesh.emissive[1],
            item.mesh.emissive[2],
          );
          gl.uniform1f(loc.uRoughness, item.mesh.roughness);
          gl.uniform1f(loc.uMetallic, item.mesh.metallic);

          const glMode =
            item.mesh.mode === 'triangles'
              ? gl.TRIANGLES
              : item.mesh.mode === 'lines'
                ? gl.LINES
                : gl.POINTS;
          if (!wire || item.mesh.mode !== 'triangles') {
            if (item.idxBuf) {
              gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, item.idxBuf);
              gl.drawElements(glMode, item.drawCount, item.idxType, 0);
            } else {
              gl.drawArrays(glMode, 0, item.drawCount);
            }
          }

          if (wire && item.wireBuf && item.wireCount > 0) {
            const wc = parseHexColor(vt.accent, [0.35, 0.62, 0.96]);
            gl.uniform1f(loc.uHasColor, 0);
            gl.uniform1f(loc.uHasTex, 0);
            gl.uniform1f(loc.uUnlit, 1);
            gl.uniform1f(loc.uAlphaCutoff, 0);
            gl.uniform4f(loc.uBaseColor, wc[0], wc[1], wc[2], 0.92);
            gl.uniform3f(loc.uEmissive, 0, 0, 0);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, item.wireBuf);
            gl.drawElements(gl.LINES, item.wireCount, item.wireType, 0);
          }
        }
      };

      drawPass(false);
      drawPass(true);
      gl.depthMask(true);

      if (rotate && visible && !contentSkipped) {
        rafId = window.requestAnimationFrame(drawFrame);
      } else {
        lastTime = 0;
      }
    };

    const schedule = () => {
      if (disposed || rafId) return;
      rafId = window.requestAnimationFrame(drawFrame);
    };
    stateRef.current.requestRender = schedule;

    for (let i = 0; i < scene.textures.length; i++) {
      textures.push(null);
      const texInfo = scene.textures[i]!;
      const img = new window.Image();
      const idx = i;
      img.onload = () => {
        if (disposed) return;
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        textures[idx] = t;
        schedule();
      };
      img.src = `data:${texInfo.mimeType};base64,${bytesToBase64(texInfo.bytes)}`;
    }

    // Pointer & multi-touch interaction (orbit, pan, pinch-zoom)
    const pointers = new Map<number, { x: number; y: number }>();
    let dragMode: 'orbit' | 'pan' | 'pinch' | null = null;
    let prevPinchDist = 0;
    let prevMid = { x: 0, y: 0 };

    const panBy = (dx: number, dy: number) => {
      const h = Math.max(container.clientHeight, 1);
      const scale = (cam.dist * 2 * Math.tan((22.5 * Math.PI) / 180)) / h;
      const cosP = Math.cos(cam.pitch);
      const fx = -cosP * Math.sin(cam.yaw);
      const fy = -Math.sin(cam.pitch);
      const fz = -cosP * Math.cos(cam.yaw);
      let rx = -fz,
        ry = 0,
        rz = fx;
      const rLen = Math.hypot(rx, ry, rz) || 1;
      rx /= rLen;
      rz /= rLen;
      const ux = ry * fz - rz * fy;
      const uy = rz * fx - rx * fz;
      const uz = rx * fy - ry * fx;
      cam.target[0] += (-dx * rx + dy * ux) * scale;
      cam.target[1] += (-dx * ry + dy * uy) * scale;
      cam.target[2] += (-dx * rz + dy * uz) * scale;
    };

    const onPointerDown = (e: any) => {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      canvas.setPointerCapture?.(e.pointerId);
      if (pointers.size === 1) {
        dragMode = e.button === 2 || e.button === 1 || e.shiftKey ? 'pan' : 'orbit';
      } else if (pointers.size === 2) {
        const [a, b] = Array.from(pointers.values());
        prevPinchDist = Math.hypot(b!.x - a!.x, b!.y - a!.y);
        prevMid = { x: (a!.x + b!.x) * 0.5, y: (a!.y + b!.y) * 0.5 };
        dragMode = 'pinch';
      }
    };

    const onPointerMove = (e: any) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (dragMode === 'pinch' && pointers.size >= 2) {
        const [a, b] = Array.from(pointers.values());
        const dist = Math.hypot(b!.x - a!.x, b!.y - a!.y);
        const mid = { x: (a!.x + b!.x) * 0.5, y: (a!.y + b!.y) * 0.5 };
        if (prevPinchDist > 1 && dist > 1) {
          cam.dist = Math.max(
            radius * 0.25,
            Math.min(radius * 20, cam.dist * (prevPinchDist / dist)),
          );
        }
        panBy(mid.x - prevMid.x, mid.y - prevMid.y);
        prevPinchDist = dist;
        prevMid = mid;
        schedule();
      } else if (dragMode === 'orbit') {
        cam.yaw -= dx * 0.0075;
        cam.pitch = Math.max(-1.52, Math.min(1.52, cam.pitch + dy * 0.0075));
        schedule();
      } else if (dragMode === 'pan') {
        panBy(dx, dy);
        schedule();
      }
    };

    const onPointerUp = (e: any) => {
      pointers.delete(e.pointerId);
      canvas.releasePointerCapture?.(e.pointerId);
      if (pointers.size === 0) dragMode = null;
      else if (pointers.size === 1) dragMode = 'orbit';
    };

    const onWheel = (e: any) => {
      e.preventDefault();
      const factor = Math.exp(Math.max(-300, Math.min(300, e.deltaY)) * 0.0014);
      cam.dist = Math.max(radius * 0.25, Math.min(radius * 20, cam.dist * factor));
      schedule();
    };

    const onDblClick = () => resetCamera();
    const onContextMenu = (e: any) => e.preventDefault();
    const onKeyDown = (e: any) => {
      if (!stateRef.current.shortcutsEnabled) return;
      if (e.defaultPrevented) return;
      if (!isContainerVisible(container)) return;
      const active = document.activeElement ?? e.target;
      if (isEditableElement(e.target) || isEditableElement(active)) return;
      if (isBlockedByOverlay(e.target, container) || isBlockedByOverlay(active, container)) return;
      if (
        isFocusInOtherMediaPreview(e.target, container) ||
        isFocusInOtherMediaPreview(active, container)
      ) {
        return;
      }
      const cmd = resolveModelShortcut(e);
      if (!cmd) return;
      if (
        cmd.type === 'toggle-auto-rotate' &&
        (isKeyboardFocusedControl(e.target, container, canvas) ||
          isKeyboardFocusedControl(active, container, canvas))
      ) {
        return;
      }
      if (cmd.type === 'orbit') {
        cam.yaw += cmd.yaw;
        cam.pitch = Math.max(-1.52, Math.min(1.52, cam.pitch + cmd.pitch));
        schedule();
      } else if (cmd.type === 'zoom') {
        cam.dist = Math.max(radius * 0.25, Math.min(radius * 20, cam.dist * cmd.factor));
        schedule();
      } else if (cmd.type === 'reset-view') {
        resetCamera();
      } else {
        stateRef.current.onShortcutCommand?.(cmd);
      }
      e.preventDefault();
      e.stopPropagation();
    };

    const onVisibility = () => {
      visible = !document.hidden;
      if (visible && stateRef.current.autoRotate) schedule();
    };
    const onContentVisibility = (e: any) => {
      contentSkipped = Boolean(e.skipped);
      if (!contentSkipped && stateRef.current.autoRotate) schedule();
    };
    const onContextLost = (e: any) => {
      e.preventDefault();
      onError('webgl');
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDblClick);
    canvas.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKeyDown, { capture: true });
    canvas.addEventListener('webglcontextlost', onContextLost);
    document.addEventListener('visibilitychange', onVisibility);
    container.addEventListener('contentvisibilityautostatechange', onContentVisibility);

    let resizeObserver: { disconnect(): void } | null = null;
    if (window.ResizeObserver) {
      const ro = new window.ResizeObserver(() => schedule());
      ro.observe(container);
      resizeObserver = ro;
    } else {
      window.addEventListener('resize', schedule);
    }

    let intersectionObserver: { disconnect(): void } | null = null;
    const supportsContentVisibility = 'contentVisibility' in document.documentElement.style;
    if (!supportsContentVisibility && window.IntersectionObserver) {
      const io = new window.IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          contentSkipped = !entry.isIntersecting;
          if (!contentSkipped && stateRef.current.autoRotate) schedule();
        },
        { rootMargin: '200px' },
      );
      io.observe(container);
      intersectionObserver = io;
    }

    schedule();
    onReady();

    return () => {
      disposed = true;
      controlsRef.current = null;
      if (rafId) window.cancelAnimationFrame(rafId);
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDblClick);
      canvas.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      canvas.removeEventListener('webglcontextlost', onContextLost);
      document.removeEventListener('visibilitychange', onVisibility);
      container.removeEventListener('contentvisibilityautostatechange', onContentVisibility);
      if (resizeObserver) resizeObserver.disconnect();
      else window.removeEventListener('resize', schedule);
      if (intersectionObserver) intersectionObserver.disconnect();
      for (const b of buffers) gl.deleteBuffer(b);
      for (const t of textures) if (t) gl.deleteTexture(t);
      if (whiteTex) gl.deleteTexture(whiteTex);
      gl.deleteProgram(program);
    };
  }, [scene, controlsRef, onReady, onError]);

  return createElement(
    'div',
    {
      ref: containerRef,
      'data-media-preview-root': 'true',
      'data-testid': 'model-viewport',
      style: {
        width: '100%',
        height: '100%',
        minHeight: 180,
        position: 'relative',
        overflow: 'hidden',
        borderRadius: 6,
        backgroundColor: viewerTheme.surface1 || viewerTheme.surface0,
        colorScheme: viewerTheme.colorScheme,
        contentVisibility: 'auto',
        containIntrinsicSize: 'auto none auto 360px',
      },
    },
    createElement('canvas', {
      ref: canvasRef,
      tabIndex: 0,
      role: 'img',
      'aria-label': label,
      'data-testid': 'model-canvas',
      style: {
        width: '100%',
        height: '100%',
        display: 'block',
        touchAction: 'none',
        cursor: 'grab',
        outline: 'none',
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// Mobile HtmlFrame HTML document generators (zero browser globals at module load)
// ---------------------------------------------------------------------------
export function buildFrameMediaHtml(theme: ViewerTheme, label: string): string {
  const safeBg = JSON.stringify(theme.surface0);
  const safeScheme = JSON.stringify(theme.colorScheme);
  const safeLabel = JSON.stringify(label);
  const safeTitle = label.replace(/[<>&"]/g, (ch) =>
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : '&quot;',
  );
  return `<!doctype html><html style="color-scheme:${theme.colorScheme}"><head><meta charset="utf-8"><meta name="color-scheme" content="${theme.colorScheme}"><title>${safeTitle}</title><style>
:root{color-scheme:${theme.colorScheme};}
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;overscroll-behavior:none;display:flex;align-items:center;justify-content:center;background:${theme.surface0};color-scheme:${theme.colorScheme};}
video,audio{width:100%;max-width:100%;max-height:100%;object-fit:contain;border-radius:6px;background:${theme.surface0};color-scheme:${theme.colorScheme};}
audio{min-height:54px;}
</style></head><body><div id="mount" style="width:100%;height:100%;display:flex;align-items:center;justify-content:center"></div><script>
(function(){
  var mount = document.getElementById('mount');
  var currentUrl = null;
  var mediaEl = null;
  var currentKind = 'video';
  var currentTransferId = 0;
  var transfer = null;
  var currentBg = ${safeBg};
  var currentScheme = ${safeScheme};
  var currentLabel = ${safeLabel};
  function post(msg){ try { window.parent.postMessage(msg, '*'); } catch(_e){} }
  function b64ToBytes(b64){
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function clampVol(v){ return Math.round(Math.max(0, Math.min(1, v)) * 100) / 100; }
  function emitState(){
    if (!mediaEl) return;
    post({ type: 'media-state', id: currentTransferId, paused: !!(mediaEl.paused || mediaEl.ended), muted: !!(mediaEl.muted || mediaEl.volume === 0), volume: clampVol(mediaEl.volume) });
  }
  function dispose(){
    if (mediaEl) { try { mediaEl.pause(); mediaEl.removeAttribute('src'); } catch(_e){} mediaEl = null; }
    mount.textContent = '';
    if (currentUrl) { try { URL.revokeObjectURL(currentUrl); } catch(_e){} currentUrl = null; }
  }
  function applyTheme(t){
    currentBg = t.surface0 || currentBg;
    currentScheme = t.colorScheme || currentScheme;
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute('content', currentScheme);
    document.documentElement.style.background = currentBg;
    document.documentElement.style.colorScheme = currentScheme;
    document.body.style.background = currentBg;
    document.body.style.colorScheme = currentScheme;
    if (mediaEl) { mediaEl.style.background = currentBg; mediaEl.style.colorScheme = currentScheme; }
  }
  function togglePlay(){
    if (!mediaEl) return;
    if (mediaEl.paused || mediaEl.ended) {
      try { var p = mediaEl.play(); if (p && p.catch) p.catch(function(){}); } catch(_e){}
    } else {
      mediaEl.pause();
    }
  }
  function seekBy(delta){
    if (!mediaEl || !isFinite(mediaEl.duration)) return;
    mediaEl.currentTime = Math.max(0, Math.min(mediaEl.duration, mediaEl.currentTime + delta));
  }
  function seekFraction(fraction){
    if (!mediaEl || !isFinite(mediaEl.duration)) return;
    mediaEl.currentTime = Math.max(0, Math.min(mediaEl.duration, mediaEl.duration * Math.max(0, Math.min(1, fraction))));
  }
  function stepFrame(dir){
    if (!mediaEl || currentKind !== 'video' || !isFinite(mediaEl.duration)) return;
    if (!mediaEl.paused) mediaEl.pause();
    mediaEl.currentTime = Math.max(0, Math.min(mediaEl.duration, mediaEl.currentTime + dir * (1 / 30)));
  }
  function adjustVolume(delta){
    if (!mediaEl) return;
    var base = (mediaEl.muted && delta > 0) ? 0 : mediaEl.volume;
    var next = clampVol(base + delta);
    if (delta > 0 && mediaEl.muted) mediaEl.muted = false;
    mediaEl.volume = next;
    if (next === 0) mediaEl.muted = true;
    emitState();
  }
  function toggleMute(){
    if (!mediaEl) return;
    if (mediaEl.muted || mediaEl.volume === 0) { mediaEl.muted = false; if (mediaEl.volume === 0) mediaEl.volume = 0.5; }
    else mediaEl.muted = true;
    emitState();
  }
  function toggleFullscreen(){
    if (!mediaEl || currentKind !== 'video') return;
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        if (document.exitFullscreen) document.exitFullscreen().catch(function(){});
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      } else if (mediaEl.requestFullscreen) {
        mediaEl.requestFullscreen().catch(function(){});
      } else if (mediaEl.webkitEnterFullscreen) {
        mediaEl.webkitEnterFullscreen();
      }
    } catch(_e){}
  }
  window.addEventListener('keydown', function(e){
    if (!mediaEl || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
    var key = e.key, lower = key.length === 1 ? key.toLowerCase() : key, shift = !!e.shiftKey;
    if (!shift && (key === ' ' || key === 'Spacebar' || e.code === 'Space' || lower === 'k')) { e.preventDefault(); togglePlay(); }
    else if (key === 'ArrowLeft') { e.preventDefault(); seekBy(shift ? -30 : -5); }
    else if (key === 'ArrowRight') { e.preventDefault(); seekBy(shift ? 30 : 5); }
    else if (!shift && lower === 'j') { e.preventDefault(); seekBy(-10); }
    else if (!shift && lower === 'l') { e.preventDefault(); seekBy(10); }
    else if (!shift && key === 'ArrowUp') { e.preventDefault(); adjustVolume(0.05); }
    else if (!shift && key === 'ArrowDown') { e.preventDefault(); adjustVolume(-0.05); }
    else if (!shift && lower === 'm') { e.preventDefault(); toggleMute(); }
    else if (!shift && lower === 'f' && currentKind === 'video') { e.preventDefault(); toggleFullscreen(); }
    else if (!shift && lower === 'r') { e.preventDefault(); post({ type: 'shortcut-command', command: { type: 'toggle-loop' } }); }
    else if (key === '<' || (shift && key === ',') || (!shift && key === '[')) { e.preventDefault(); post({ type: 'shortcut-command', command: { type: 'speed-step', direction: -1 } }); }
    else if (key === '>' || (shift && key === '.') || (!shift && key === ']')) { e.preventDefault(); post({ type: 'shortcut-command', command: { type: 'speed-step', direction: 1 } }); }
    else if (!shift && (key === 'Backspace' || key === '\\\\')) { e.preventDefault(); post({ type: 'shortcut-command', command: { type: 'speed-reset' } }); }
    else if (!shift && key === ',' && currentKind === 'video') { e.preventDefault(); stepFrame(-1); }
    else if (!shift && key === '.' && currentKind === 'video') { e.preventDefault(); stepFrame(1); }
    else if (!shift && key.length === 1 && key >= '0' && key <= '9') { e.preventDefault(); seekFraction(Number(key) / 10); }
    else if (!shift && key === 'Home') { e.preventDefault(); seekFraction(0); }
    else if (!shift && key === 'End') { e.preventDefault(); seekFraction(1); }
  }, true);
  window.addEventListener('message', function(ev){
    var msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'theme') { applyTheme(msg); return; }
    if (msg.type === 'dispose') { dispose(); return; }
    if (msg.type === 'media-start') {
      dispose();
      currentKind = msg.kind === 'audio' ? 'audio' : 'video';
      currentTransferId = msg.id;
      transfer = { id: msg.id, kind: currentKind, mimeType: msg.mimeType, loop: !!msg.loop, rate: msg.rate || 1, chunks: [] };
      return;
    }
    if (msg.type === 'media-chunk' && transfer && msg.id === transfer.id) {
      transfer.chunks.push(b64ToBytes(msg.data));
      return;
    }
    if (msg.type === 'media-end' && transfer && msg.id === transfer.id) {
      var t = transfer;
      transfer = null;
      try {
        var blob = new Blob(t.chunks, { type: t.mimeType || 'application/octet-stream' });
        currentUrl = URL.createObjectURL(blob);
        var el = document.createElement(t.kind === 'audio' ? 'audio' : 'video');
        el.controls = true;
        el.autoplay = false;
        el.playsInline = true;
        el.setAttribute('playsinline', '');
        el.preload = 'metadata';
        el.loop = t.loop;
        el.playbackRate = t.rate;
        el.setAttribute('aria-label', currentLabel);
        el.style.background = currentBg;
        el.style.colorScheme = currentScheme;
        el.onloadedmetadata = function(){
          post({ type: 'media-ready', id: t.id, duration: el.duration, width: el.videoWidth || 0, height: el.videoHeight || 0 });
          emitState();
        };
        el.onplay = emitState;
        el.onpause = emitState;
        el.onended = emitState;
        el.onvolumechange = emitState;
        el.onerror = function(){ post({ type: 'media-error', id: t.id }); };
        var src = document.createElement('source');
        src.src = currentUrl;
        src.type = t.mimeType;
        src.onerror = function(){ post({ type: 'media-error', id: t.id }); };
        el.appendChild(src);
        mount.appendChild(el);
        mediaEl = el;
      } catch(err) {
        post({ type: 'media-error', id: t.id, message: String(err && err.message || err) });
      }
      return;
    }
    if (!mediaEl) return;
    if (msg.type === 'toggle-play') togglePlay();
    else if (msg.type === 'seek') seekBy(msg.delta);
    else if (msg.type === 'seek-fraction') seekFraction(msg.fraction);
    else if (msg.type === 'frame-step') stepFrame(msg.direction);
    else if (msg.type === 'volume') adjustVolume(msg.delta);
    else if (msg.type === 'toggle-mute') toggleMute();
    else if (msg.type === 'toggle-fullscreen') toggleFullscreen();
    else if (msg.type === 'loop') mediaEl.loop = !!msg.value;
    else if (msg.type === 'rate') mediaEl.playbackRate = msg.value;
  });
  document.addEventListener('visibilitychange', function(){ if (document.hidden && mediaEl) mediaEl.pause(); });
  post({ type: 'frame-ready' });
})();
</script></body></html>`;
}

export function buildFrameModelHtml(theme: ViewerTheme, label: string): string {
  const safeTheme = JSON.stringify(theme);
  const safeLabel = JSON.stringify(label);
  const vsSrc = JSON.stringify(MESH_VERTEX_SHADER);
  const fsSrc = JSON.stringify(MESH_FRAGMENT_SHADER);
  return `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;overscroll-behavior:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;background:${theme.surface1 || theme.surface0};color-scheme:${theme.colorScheme};}
canvas{width:100%;height:100%;display:block;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;outline:none;}
</style></head><body><canvas id="c" tabindex="0" role="img"></canvas><script>
(function(){
  var canvas = document.getElementById('c');
  canvas.setAttribute('aria-label', ${safeLabel});
  var vt = ${safeTheme};
  var opts = { wireframe: false, grid: true, autoRotate: false };
  function post(msg){ try { window.parent.postMessage(msg, '*'); } catch(_e){} }
  function b64ToBytes(b64){
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function concatChunks(chunks){
    var total = 0;
    for (var i = 0; i < chunks.length; i++) total += chunks[i].byteLength;
    var out = new Uint8Array(total);
    var off = 0;
    for (var i = 0; i < chunks.length; i++) { out.set(chunks[i], off); off += chunks[i].byteLength; }
    return out;
  }
  function parseHex(hex, fb){
    var c = String(hex || '').trim().replace(/^#/, '');
    if (c.length === 3) c = c[0]+c[0]+c[1]+c[1]+c[2]+c[2];
    if (c.length >= 6) {
      var r = parseInt(c.slice(0,2),16), g = parseInt(c.slice(2,4),16), b = parseInt(c.slice(4,6),16);
      if (isFinite(r)&&isFinite(g)&&isFinite(b)) return [r/255,g/255,b/255];
    }
    return fb;
  }
  function perspective(fov, aspect, near, far){
    var f = 1/Math.tan(fov*0.5), nf = 1/(near-far), o = new Float32Array(16);
    o[0]=f/Math.max(aspect,0.001); o[5]=f; o[10]=(far+near)*nf; o[11]=-1; o[14]=2*far*near*nf;
    return o;
  }
  function lookAt(eye, target){
    var zx=eye[0]-target[0], zy=eye[1]-target[1], zz=eye[2]-target[2];
    var l=Math.hypot(zx,zy,zz)||1; zx/=l; zy/=l; zz/=l;
    var xx=zz, xy=0, xz=-zx; l=Math.hypot(xx,xy,xz)||1; xx/=l; xz/=l;
    var yx=zy*xz-zz*xy, yy=zz*xx-zx*xz, yz=zx*xy-zy*xx;
    var o=new Float32Array(16);
    o[0]=xx;o[1]=yx;o[2]=zx;o[4]=xy;o[5]=yy;o[6]=zy;o[8]=xz;o[9]=yz;o[10]=zz;
    o[12]=-(xx*eye[0]+xy*eye[1]+xz*eye[2]);
    o[13]=-(yx*eye[0]+yy*eye[1]+yz*eye[2]);
    o[14]=-(zx*eye[0]+zy*eye[1]+zz*eye[2]);
    o[15]=1; return o;
  }
  function mul(a,b){
    var o=new Float32Array(16);
    for(var c=0;c<4;c++){
      var b0=b[c*4],b1=b[c*4+1],b2=b[c*4+2],b3=b[c*4+3];
      o[c*4]=a[0]*b0+a[4]*b1+a[8]*b2+a[12]*b3;
      o[c*4+1]=a[1]*b0+a[5]*b1+a[9]*b2+a[13]*b3;
      o[c*4+2]=a[2]*b0+a[6]*b1+a[10]*b2+a[14]*b3;
      o[c*4+3]=a[3]*b0+a[7]*b1+a[11]*b2+a[15]*b3;
    }
    return o;
  }
  var gl = canvas.getContext('webgl2',{antialias:true,alpha:false}) || canvas.getContext('webgl',{antialias:true,alpha:false});
  if (!gl) { post({ type: 'model-error', reason: 'webgl' }); return; }
  var isW2 = typeof gl.VERTEX_ARRAY_BINDING === 'number' && typeof gl.drawElementsInstanced === 'function';
  var hasU32 = isW2 || !!gl.getExtension('OES_element_index_uint');
  function mkShader(t,s){ var sh=gl.createShader(t); gl.shaderSource(sh,s); gl.compileShader(sh); if(!gl.getShaderParameter(sh,gl.COMPILE_STATUS)) return null; return sh; }
  var vs = mkShader(gl.VERTEX_SHADER, ${vsSrc}), fs = mkShader(gl.FRAGMENT_SHADER, ${fsSrc});
  var prog = gl.createProgram(); gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { post({ type: 'model-error', reason: 'render' }); return; }
  var loc = {
    aPos: gl.getAttribLocation(prog,'aPos'), aNorm: gl.getAttribLocation(prog,'aNorm'),
    aUv: gl.getAttribLocation(prog,'aUv'), aCol: gl.getAttribLocation(prog,'aCol'),
    uMvp: gl.getUniformLocation(prog,'uMvp'), uHasColor: gl.getUniformLocation(prog,'uHasColor'),
    uPointSize: gl.getUniformLocation(prog,'uPointSize'), uBaseColor: gl.getUniformLocation(prog,'uBaseColor'),
    uEmissive: gl.getUniformLocation(prog,'uEmissive'), uRoughness: gl.getUniformLocation(prog,'uRoughness'),
    uMetallic: gl.getUniformLocation(prog,'uMetallic'), uHasTex: gl.getUniformLocation(prog,'uHasTex'),
    uUnlit: gl.getUniformLocation(prog,'uUnlit'), uAlphaCutoff: gl.getUniformLocation(prog,'uAlphaCutoff'),
    uCamPos: gl.getUniformLocation(prog,'uCamPos'), uIsDark: gl.getUniformLocation(prog,'uIsDark'),
    uTex: gl.getUniformLocation(prog,'uTex')
  };
  var whiteTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, whiteTex);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);

  var gpuMeshes = [], buffers = [], textures = [], textureUrls = [], grid = null;
  var bounds = { min:[0,0,0], max:[1,1,1], center:[0,0,0], radius:1 };
  var cam = { yaw: 0.65, pitch: 0.38, dist: 3, target: [0,0,0] };
  var rafId = 0, lastTime = 0, visible = !document.hidden;
  var pending = null;

  function mkBuf(target, data){ var b=gl.createBuffer(); gl.bindBuffer(target,b); gl.bufferData(target,data,gl.STATIC_DRAW); buffers.push(b); return b; }
  function clearScene(){
    for(var i=0;i<buffers.length;i++) gl.deleteBuffer(buffers[i]);
    for(var j=0;j<textures.length;j++) if(textures[j]) gl.deleteTexture(textures[j]);
    for(var k=0;k<textureUrls.length;k++) try{URL.revokeObjectURL(textureUrls[k]);}catch(_e){}
    buffers=[]; textures=[]; textureUrls=[]; gpuMeshes=[]; grid=null;
  }
  function resetCam(){
    var aspect = Math.max(canvas.clientWidth || 1, 1) / Math.max(canvas.clientHeight || 1, 1);
    var tanHalfY = Math.tan(22.5*Math.PI/180);
    var tanHalfMin = Math.min(tanHalfY, tanHalfY * Math.max(aspect, 0.25));
    var d = (bounds.radius / tanHalfMin) * 1.25;
    cam = { yaw:0.65, pitch:0.38, dist:d, target:[bounds.center[0],bounds.center[1],bounds.center[2]] };
    schedule();
  }
  function buildGrid(){
    var half=Math.max(bounds.radius*1.4,0.5), div=10, step=(half*2)/div, y=bounds.min[1], cx=bounds.center[0], cz=bounds.center[2];
    function mkColors(dark){
      var maj=dark?[0.34,0.37,0.42,0.65]:[0.55,0.58,0.64,0.55], min=dark?[0.24,0.27,0.31,0.45]:[0.74,0.77,0.81,0.45];
      var xa=dark?[0.78,0.34,0.34,0.75]:[0.78,0.25,0.25,0.65], za=dark?[0.34,0.56,0.86,0.75]:[0.22,0.45,0.82,0.65];
      var col=[];
      for(var i=0;i<=div;i++){
        var czc=(i===div/2)?za:(i===0||i===div?maj:min);
        var cxc=(i===div/2)?xa:(i===0||i===div?maj:min);
        col.push(czc[0],czc[1],czc[2],czc[3],czc[0],czc[1],czc[2],czc[3],cxc[0],cxc[1],cxc[2],cxc[3],cxc[0],cxc[1],cxc[2],cxc[3]);
      }
      return new Float32Array(col);
    }
    var pos=[];
    for(var i=0;i<=div;i++){ var d=-half+i*step; pos.push(cx+d,y,cz-half,cx+d,y,cz+half,cx-half,y,cz+d,cx+half,y,cz+d); }
    grid = { pos: mkBuf(gl.ARRAY_BUFFER,new Float32Array(pos)), dark: mkBuf(gl.ARRAY_BUFFER,mkColors(true)), light: mkBuf(gl.ARRAY_BUFFER,mkColors(false)), count: pos.length/3 };
  }
  function schedule(){ if(!rafId) rafId=window.requestAnimationFrame(draw); }
  function draw(now){
    rafId = 0;
    if (opts.autoRotate && visible) {
      var dt = lastTime ? Math.min((now-lastTime)/1000,0.1) : 0;
      cam.yaw += dt*0.45;
    }
    lastTime = now;
    var dpr = Math.min(window.devicePixelRatio||1,2);
    var w = Math.max(1, Math.round(canvas.clientWidth*dpr)), h = Math.max(1, Math.round(canvas.clientHeight*dpr));
    if (canvas.width!==w||canvas.height!==h){ canvas.width=w; canvas.height=h; }
    gl.viewport(0,0,w,h);
    var isDark = vt.colorScheme === 'dark';
    var bg = parseHex(vt.surface1 || vt.surface0, isDark?[0.11,0.13,0.15]:[0.96,0.96,0.97]);
    gl.clearColor(bg[0],bg[1],bg[2],1); gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    if (!gpuMeshes.length) return;
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.depthMask(true);
    var cp=Math.cos(cam.pitch), eye=[cam.target[0]+cam.dist*cp*Math.sin(cam.yaw), cam.target[1]+cam.dist*Math.sin(cam.pitch), cam.target[2]+cam.dist*cp*Math.cos(cam.yaw)];
    var near=Math.max(cam.dist*0.008,bounds.radius*0.001), far=Math.max(cam.dist+bounds.radius*12,bounds.radius*24);
    var mvp = mul(perspective(45*Math.PI/180, w/Math.max(h,1), near, far), lookAt(eye, cam.target));
    gl.useProgram(prog); gl.uniformMatrix4fv(loc.uMvp,false,mvp); gl.uniform3f(loc.uCamPos,eye[0],eye[1],eye[2]);
    gl.uniform1f(loc.uIsDark,isDark?1:0); gl.uniform1f(loc.uPointSize,3.0); gl.activeTexture(gl.TEXTURE0); gl.uniform1i(loc.uTex,0);
    if (opts.grid && grid) {
      gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
      gl.bindBuffer(gl.ARRAY_BUFFER,grid.pos); gl.enableVertexAttribArray(loc.aPos); gl.vertexAttribPointer(loc.aPos,3,gl.FLOAT,false,0,0);
      if(loc.aNorm>=0){gl.disableVertexAttribArray(loc.aNorm);gl.vertexAttrib3f(loc.aNorm,0,1,0);}
      if(loc.aUv>=0){gl.disableVertexAttribArray(loc.aUv);gl.vertexAttrib2f(loc.aUv,0,0);}
      if(loc.aCol>=0){gl.bindBuffer(gl.ARRAY_BUFFER,isDark?grid.dark:grid.light);gl.enableVertexAttribArray(loc.aCol);gl.vertexAttribPointer(loc.aCol,4,gl.FLOAT,false,0,0);}
      gl.uniform1f(loc.uHasColor,1); gl.uniform1f(loc.uHasTex,0); gl.uniform1f(loc.uUnlit,1); gl.uniform1f(loc.uAlphaCutoff,0);
      gl.uniform4f(loc.uBaseColor,1,1,1,1); gl.uniform3f(loc.uEmissive,0,0,0);
      gl.drawArrays(gl.LINES,0,grid.count); gl.disable(gl.BLEND);
    }
    function pass(transparent){
      if(transparent){gl.enable(gl.BLEND);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);gl.depthMask(false);}else{gl.disable(gl.BLEND);gl.depthMask(true);}
      for(var i=0;i<gpuMeshes.length;i++){
        var m=gpuMeshes[i]; if((m.alphaMode==='BLEND')!==transparent) continue;
        if(m.doubleSided||m.mode!=='triangles') gl.disable(gl.CULL_FACE); else {gl.enable(gl.CULL_FACE);gl.cullFace(gl.BACK);}
        gl.bindBuffer(gl.ARRAY_BUFFER,m.pos); gl.enableVertexAttribArray(loc.aPos); gl.vertexAttribPointer(loc.aPos,3,gl.FLOAT,false,0,0);
        if(loc.aNorm>=0){ if(m.norm){gl.bindBuffer(gl.ARRAY_BUFFER,m.norm);gl.enableVertexAttribArray(loc.aNorm);gl.vertexAttribPointer(loc.aNorm,3,gl.FLOAT,false,0,0);}else{gl.disableVertexAttribArray(loc.aNorm);gl.vertexAttrib3f(loc.aNorm,0,1,0);} }
        if(loc.aUv>=0){ if(m.uv){gl.bindBuffer(gl.ARRAY_BUFFER,m.uv);gl.enableVertexAttribArray(loc.aUv);gl.vertexAttribPointer(loc.aUv,2,gl.FLOAT,false,0,0);}else{gl.disableVertexAttribArray(loc.aUv);gl.vertexAttrib2f(loc.aUv,0,0);} }
        if(loc.aCol>=0){ if(m.col){gl.bindBuffer(gl.ARRAY_BUFFER,m.col);gl.enableVertexAttribArray(loc.aCol);gl.vertexAttribPointer(loc.aCol,4,gl.FLOAT,false,0,0);gl.uniform1f(loc.uHasColor,1);}else{gl.disableVertexAttribArray(loc.aCol);gl.vertexAttrib4f(loc.aCol,1,1,1,1);gl.uniform1f(loc.uHasColor,0);} }
        var tx = m.texIdx!==null ? textures[m.texIdx] : null;
        gl.bindTexture(gl.TEXTURE_2D, tx||whiteTex);
        gl.uniform1f(loc.uHasTex, tx&&m.uv?1:0); gl.uniform1f(loc.uUnlit, m.mode==='triangles'?0:1);
        gl.uniform1f(loc.uAlphaCutoff, m.alphaMode==='MASK'?m.alphaCutoff:0);
        gl.uniform4f(loc.uBaseColor,m.baseColor[0],m.baseColor[1],m.baseColor[2],m.baseColor[3]);
        gl.uniform3f(loc.uEmissive,m.emissive[0],m.emissive[1],m.emissive[2]);
        gl.uniform1f(loc.uRoughness,m.roughness); gl.uniform1f(loc.uMetallic,m.metallic);
        var gm = m.mode==='triangles'?gl.TRIANGLES:(m.mode==='lines'?gl.LINES:gl.POINTS);
        if(!opts.wireframe||m.mode!=='triangles'){
          if(m.idx){gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,m.idx);gl.drawElements(gm,m.count,m.idxType,0);}else{gl.drawArrays(gm,0,m.count);}
        }
        if(opts.wireframe&&m.wire&&m.wireCount>0){
          var wc=parseHex(vt.accent,[0.35,0.62,0.96]);
          gl.uniform1f(loc.uHasColor,0);gl.uniform1f(loc.uHasTex,0);gl.uniform1f(loc.uUnlit,1);gl.uniform1f(loc.uAlphaCutoff,0);
          gl.uniform4f(loc.uBaseColor,wc[0],wc[1],wc[2],0.92);gl.uniform3f(loc.uEmissive,0,0,0);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,m.wire);gl.drawElements(gl.LINES,m.wireCount,m.wireType,0);
        }
      }
    }
    pass(false); pass(true); gl.depthMask(true);
    if (opts.autoRotate && visible) rafId=window.requestAnimationFrame(draw); else lastTime=0;
  }

  var ptrs = new Map(), dragMode = null, prevDist = 0, prevMid = {x:0,y:0};
  function panBy(dx,dy){
    var h=Math.max(canvas.clientHeight,1), sc=(cam.dist*2*Math.tan(22.5*Math.PI/180))/h;
    var cp=Math.cos(cam.pitch), fx=-cp*Math.sin(cam.yaw), fy=-Math.sin(cam.pitch), fz=-cp*Math.cos(cam.yaw);
    var rx=-fz, rz=fx, rl=Math.hypot(rx,rz)||1; rx/=rl; rz/=rl;
    var ux=-rz*fy, uy=rz*fx-rx*fz, uz=rx*fy;
    cam.target[0]+=(-dx*rx+dy*ux)*sc; cam.target[1]+=(dy*uy)*sc; cam.target[2]+=(-dx*rz+dy*uz)*sc;
  }
  canvas.addEventListener('pointerdown',function(e){
    ptrs.set(e.pointerId,{x:e.clientX,y:e.clientY});
    try{canvas.setPointerCapture(e.pointerId);}catch(_e){}
    if(ptrs.size===1) dragMode=(e.button===2||e.button===1||e.shiftKey)?'pan':'orbit';
    else if(ptrs.size===2){ var v=Array.from(ptrs.values()); prevDist=Math.hypot(v[1].x-v[0].x,v[1].y-v[0].y); prevMid={x:(v[0].x+v[1].x)*0.5,y:(v[0].y+v[1].y)*0.5}; dragMode='pinch'; }
  });
  canvas.addEventListener('pointermove',function(e){
    var p=ptrs.get(e.pointerId); if(!p) return;
    var dx=e.clientX-p.x, dy=e.clientY-p.y; ptrs.set(e.pointerId,{x:e.clientX,y:e.clientY});
    if(dragMode==='pinch'&&ptrs.size>=2){
      var v=Array.from(ptrs.values()), d=Math.hypot(v[1].x-v[0].x,v[1].y-v[0].y), mid={x:(v[0].x+v[1].x)*0.5,y:(v[0].y+v[1].y)*0.5};
      if(prevDist>1&&d>1) cam.dist=Math.max(bounds.radius*0.25,Math.min(bounds.radius*20,cam.dist*(prevDist/d)));
      panBy(mid.x-prevMid.x,mid.y-prevMid.y); prevDist=d; prevMid=mid; schedule();
    } else if(dragMode==='orbit'){ cam.yaw-=dx*0.0075; cam.pitch=Math.max(-1.52,Math.min(1.52,cam.pitch+dy*0.0075)); schedule(); }
    else if(dragMode==='pan'){ panBy(dx,dy); schedule(); }
  });
  function ptrEnd(e){ ptrs.delete(e.pointerId); if(ptrs.size===0) dragMode=null; else if(ptrs.size===1) dragMode='orbit'; }
  canvas.addEventListener('pointerup',ptrEnd); canvas.addEventListener('pointercancel',ptrEnd);
  canvas.addEventListener('wheel',function(e){ e.preventDefault(); cam.dist=Math.max(bounds.radius*0.25,Math.min(bounds.radius*20,cam.dist*Math.exp(Math.max(-300,Math.min(300,e.deltaY))*0.0014))); schedule(); },{passive:false});
  canvas.addEventListener('dblclick',resetCam);
  canvas.addEventListener('contextmenu',function(e){e.preventDefault();});
  window.addEventListener('resize',schedule);
  document.addEventListener('visibilitychange',function(){ visible=!document.hidden; if(visible&&opts.autoRotate) schedule(); });

  window.addEventListener('message',function(ev){
    var msg = ev && ev.data; if(!msg||typeof msg!=='object') return;
    if(msg.type==='theme'){
      vt = msg.theme || vt;
      var bg = vt.surface1 || vt.surface0;
      document.documentElement.style.background = bg; document.documentElement.style.colorScheme = vt.colorScheme;
      document.body.style.background = bg; document.body.style.colorScheme = vt.colorScheme;
      schedule(); return;
    }
    if(msg.type==='reset'){ resetCam(); return; }
    if(msg.type==='wireframe'){ opts.wireframe=!!msg.value; schedule(); return; }
    if(msg.type==='grid'){ opts.grid=!!msg.value; schedule(); return; }
    if(msg.type==='autoRotate'){ opts.autoRotate=!!msg.value; schedule(); return; }
    if(msg.type==='model-start'){
      clearScene();
      pending = { id: msg.id, bounds: msg.bounds, meshes: [], textures: [] };
      return;
    }
    if(msg.type==='model-mesh-meta' && pending && msg.id===pending.id){
      pending.meshes.push({ meta: msg.meta, pos:[], norm:[], uv:[], col:[], idx:[] });
      return;
    }
    if(msg.type==='model-chunk' && pending && msg.id===pending.id){
      var m = pending.meshes[msg.meshIndex];
      if (m && m[msg.field]) m[msg.field].push(b64ToBytes(msg.data));
      return;
    }
    if(msg.type==='model-texture-chunk' && pending && msg.id===pending.id){
      var entry = pending.textures[msg.index] || (pending.textures[msg.index] = { mimeType: msg.mimeType || 'image/png', chunks: [] });
      entry.chunks.push(b64ToBytes(msg.data));
      return;
    }
    if(msg.type==='model-end' && pending && msg.id===pending.id){
      var job = pending; pending = null;
      try {
        bounds = job.bounds;
        buildGrid();
        for(var i=0;i<job.meshes.length;i++){
          var src = job.meshes[i], meta = src.meta;
          var posBytes = concatChunks(src.pos);
          var positions = new Float32Array(posBytes.buffer, posBytes.byteOffset, posBytes.byteLength/4);
          var normBytes = src.norm.length ? concatChunks(src.norm) : null;
          var normals = normBytes ? new Float32Array(normBytes.buffer, normBytes.byteOffset, normBytes.byteLength/4) : null;
          var uvBytes = src.uv.length ? concatChunks(src.uv) : null;
          var uvs = uvBytes ? new Float32Array(uvBytes.buffer, uvBytes.byteOffset, uvBytes.byteLength/4) : null;
          var colBytes = src.col.length ? concatChunks(src.col) : null;
          var colors = colBytes ? new Float32Array(colBytes.buffer, colBytes.byteOffset, colBytes.byteLength/4) : null;
          var idxBytes = src.idx.length ? concatChunks(src.idx) : null;
          var indices = idxBytes ? new Uint32Array(idxBytes.buffer, idxBytes.byteOffset, idxBytes.byteLength/4) : null;
          var vCount = Math.floor(positions.length/3);
          var maxI = 0; if(indices) for(var k=0;k<indices.length;k++) if(indices[k]>maxI) maxI=indices[k];
          var idxBuf = null, idxType = gl.UNSIGNED_SHORT, count = vCount;
          if(indices && (hasU32 || maxI<=65535)){
            idxBuf = mkBuf(gl.ELEMENT_ARRAY_BUFFER, maxI<=65535 ? new Uint16Array(indices) : indices);
            idxType = maxI<=65535 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
            count = indices.length;
          }
          var wireBuf=null, wireType=gl.UNSIGNED_SHORT, wireCount=0;
          if(meta.mode==='triangles' && vCount>0 && (hasU32||vCount<=65535)){
            var tc = Math.floor((indices?indices.length:vCount)/3);
            var wi = new Uint32Array(tc*6);
            for(var t=0;t<tc;t++){
              var a=indices?indices[t*3]:t*3, b=indices?indices[t*3+1]:t*3+1, c=indices?indices[t*3+2]:t*3+2;
              wi[t*6]=a;wi[t*6+1]=b;wi[t*6+2]=b;wi[t*6+3]=c;wi[t*6+4]=c;wi[t*6+5]=a;
            }
            wireBuf = mkBuf(gl.ELEMENT_ARRAY_BUFFER, vCount<=65535 ? new Uint16Array(wi) : wi);
            wireType = vCount<=65535 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT;
            wireCount = wi.length;
          }
          gpuMeshes.push({
            mode: meta.mode, baseColor: meta.baseColor, emissive: meta.emissive,
            metallic: meta.metallic, roughness: meta.roughness, doubleSided: meta.doubleSided,
            alphaMode: meta.alphaMode, alphaCutoff: meta.alphaCutoff, texIdx: meta.textureIndex,
            pos: mkBuf(gl.ARRAY_BUFFER,positions), norm: normals?mkBuf(gl.ARRAY_BUFFER,normals):null,
            uv: uvs?mkBuf(gl.ARRAY_BUFFER,uvs):null, col: colors?mkBuf(gl.ARRAY_BUFFER,colors):null,
            idx: idxBuf, idxType: idxType, count: count, wire: wireBuf, wireType: wireType, wireCount: wireCount
          });
        }
        for(var ti=0;ti<job.textures.length;ti++){
          textures.push(null);
          var texEntry = job.textures[ti];
          if(!texEntry || !texEntry.chunks || !texEntry.chunks.length) continue;
          var texUrl = URL.createObjectURL(new Blob(texEntry.chunks, { type: texEntry.mimeType || 'image/png' }));
          textureUrls.push(texUrl);
          (function(idx, url){
            var im = new Image();
            im.onload = function(){
              var t=gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D,t);
              gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,0);
              gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,im);
              gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
              gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
              gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
              gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
              textures[idx]=t; schedule();
            };
            im.src = url;
          })(ti, texUrl);
        }
        resetCam();
        post({ type: 'model-ready', id: job.id });
      } catch(err) {
        post({ type: 'model-error', id: job.id, reason: 'render', message: String(err&&err.message||err) });
      }
    }
  });
  post({ type: 'frame-ready' });
})();
</script></body></html>`;
}
