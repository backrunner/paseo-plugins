import * as PaseoUI from '@getpaseo/plugin/client/ui';
import {
  type ComponentType,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { bytesToBase64, type MediaKind } from '../shared/media';
import type { ModelScene } from '../shared/model3d';
import type { MediaShortcutCommand } from '../shared/shortcuts';
import {
  buildFrameMediaHtml,
  buildFrameModelHtml,
  type MediaHandle,
  type MediaPlaybackState,
  type ModelHandle,
  type ViewerTheme,
} from './web';

export interface HtmlFrameHandle {
  postMessage(value: unknown): void;
}

export interface HtmlFrameProps {
  ref?: Ref<HtmlFrameHandle>;
  html: string;
  fill?: boolean;
  scrollEnabled?: boolean;
  active?: boolean;
  testID?: string;
  onMessage?: (value: unknown) => void;
  onError?: (event: { type: string; message: string }) => void;
  onLoad?: () => void;
}

type HtmlFrameComponent = ComponentType<HtmlFrameProps>;

function getHostHtmlFrame(): HtmlFrameComponent | undefined {
  const candidate = (PaseoUI as Record<string, unknown>).HtmlFrame;
  return typeof candidate === 'function' || (typeof candidate === 'object' && candidate !== null)
    ? (candidate as HtmlFrameComponent)
    : undefined;
}

export function hasHtmlFrame(): boolean {
  return getHostHtmlFrame() !== undefined;
}

// Safely below HtmlFrame's 4 MB JSON message cap (768 KiB raw -> ~1.02 MiB base64).
const CHUNK_BYTES = 768 * 1024;

function typedArrayBytes(view: ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function sendChunks(
  post: (msg: unknown) => void,
  bytes: Uint8Array,
  makeMessage: (base64: string, index: number) => unknown,
) {
  let index = 0;
  for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + CHUNK_BYTES));
    post(makeMessage(bytesToBase64(slice), index++));
  }
}

export interface FrameMediaPlayerProps {
  bytes: Uint8Array;
  kind: Exclude<MediaKind, 'model'>;
  mimeType: string;
  label: string;
  loop: boolean;
  rate: number;
  viewerTheme: ViewerTheme;
  controlsRef: { current: MediaHandle | null };
  onReady(info: { duration: number; width: number; height: number }): void;
  onPlaybackStateChange?(state: MediaPlaybackState): void;
  onShortcutCommand?(command: MediaShortcutCommand): void;
  onError(): void;
}

export function FrameMediaPlayer({
  bytes,
  kind,
  mimeType,
  label,
  loop,
  rate,
  viewerTheme,
  controlsRef,
  onReady,
  onPlaybackStateChange,
  onShortcutCommand,
  onError,
}: FrameMediaPlayerProps) {
  const HostHtmlFrame = getHostHtmlFrame();
  const frameRef = useRef<HtmlFrameHandle | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const transferId = useRef(0);
  const initialThemeRef = useRef(viewerTheme);
  const html = useMemo(() => buildFrameMediaHtml(initialThemeRef.current, label), [label]);

  useEffect(() => {
    controlsRef.current = {
      togglePlay() {
        frameRef.current?.postMessage({ type: 'toggle-play' });
      },
      seek(delta) {
        frameRef.current?.postMessage({ type: 'seek', delta });
      },
      seekToFraction(fraction) {
        frameRef.current?.postMessage({ type: 'seek-fraction', fraction });
      },
      stepFrame(direction) {
        frameRef.current?.postMessage({ type: 'frame-step', direction });
      },
      adjustVolume(delta) {
        frameRef.current?.postMessage({ type: 'volume', delta });
      },
      toggleMute() {
        frameRef.current?.postMessage({ type: 'toggle-mute' });
      },
      toggleFullscreen() {
        frameRef.current?.postMessage({ type: 'toggle-fullscreen' });
      },
    };
    return () => {
      controlsRef.current = null;
      frameRef.current?.postMessage({ type: 'dispose' });
    };
  }, [controlsRef]);

  useEffect(() => {
    if (!frameReady) return;
    const id = ++transferId.current;
    const post = (msg: unknown) => frameRef.current?.postMessage(msg);
    post({
      type: 'media-start',
      id,
      kind,
      mimeType,
      loop,
      rate,
    });
    sendChunks(post, bytes, (data, index) => ({
      type: 'media-chunk',
      id,
      index,
      data,
    }));
    post({ type: 'media-end', id });
  }, [frameReady, bytes, kind, mimeType]);

  useEffect(() => {
    if (frameReady) frameRef.current?.postMessage({ type: 'loop', value: loop });
  }, [frameReady, loop]);

  useEffect(() => {
    if (frameReady) frameRef.current?.postMessage({ type: 'rate', value: rate });
  }, [frameReady, rate]);

  useEffect(() => {
    if (frameReady) {
      frameRef.current?.postMessage({
        type: 'theme',
        colorScheme: viewerTheme.colorScheme,
        surface0: viewerTheme.surface0,
      });
    }
  }, [frameReady, viewerTheme]);

  const handleMessage = useCallback(
    (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const msg = value as Record<string, unknown>;
      if (msg.type === 'frame-ready') {
        setFrameReady(true);
      } else if (msg.type === 'media-ready' && msg.id === transferId.current) {
        onReady({
          duration: typeof msg.duration === 'number' ? msg.duration : NaN,
          width: typeof msg.width === 'number' ? msg.width : 0,
          height: typeof msg.height === 'number' ? msg.height : 0,
        });
      } else if (msg.type === 'media-state' && msg.id === transferId.current) {
        onPlaybackStateChange?.({
          paused: Boolean(msg.paused),
          muted: Boolean(msg.muted),
          volume: typeof msg.volume === 'number' ? msg.volume : 1,
        });
      } else if (
        msg.type === 'shortcut-command' &&
        msg.command &&
        typeof msg.command === 'object'
      ) {
        onShortcutCommand?.(msg.command as MediaShortcutCommand);
      } else if (msg.type === 'media-error' && msg.id === transferId.current) {
        onError();
      }
    },
    [onError, onPlaybackStateChange, onReady, onShortcutCommand],
  );

  if (!HostHtmlFrame) return null;
  return (
    <HostHtmlFrame
      ref={frameRef}
      html={html}
      fill
      scrollEnabled={false}
      testID="media-html-frame"
      onMessage={handleMessage}
      onError={() => onError()}
    />
  );
}

export interface FrameModelViewerProps {
  scene: ModelScene;
  label: string;
  wireframe: boolean;
  showGrid: boolean;
  autoRotate: boolean;
  viewerTheme: ViewerTheme;
  controlsRef: { current: ModelHandle | null };
  onReady(): void;
  onError(reason: 'webgl' | 'render'): void;
}

export function FrameModelViewer({
  scene,
  label,
  wireframe,
  showGrid,
  autoRotate,
  viewerTheme,
  controlsRef,
  onReady,
  onError,
}: FrameModelViewerProps) {
  const HostHtmlFrame = getHostHtmlFrame();
  const frameRef = useRef<HtmlFrameHandle | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const transferId = useRef(0);
  const initialThemeRef = useRef(viewerTheme);
  const html = useMemo(() => buildFrameModelHtml(initialThemeRef.current, label), [label]);

  useEffect(() => {
    controlsRef.current = {
      resetView() {
        frameRef.current?.postMessage({ type: 'reset' });
      },
    };
    return () => {
      controlsRef.current = null;
    };
  }, [controlsRef]);

  useEffect(() => {
    if (!frameReady) return;
    const id = ++transferId.current;
    const post = (msg: unknown) => frameRef.current?.postMessage(msg);
    post({ type: 'model-start', id, bounds: scene.bounds });
    for (let i = 0; i < scene.meshes.length; i++) {
      const m = scene.meshes[i]!;
      post({
        type: 'model-mesh-meta',
        id,
        meta: {
          mode: m.mode,
          baseColor: m.baseColor,
          emissive: m.emissive,
          metallic: m.metallic,
          roughness: m.roughness,
          doubleSided: m.doubleSided,
          alphaMode: m.alphaMode,
          alphaCutoff: m.alphaCutoff,
          textureIndex: m.textureIndex,
        },
      });
      sendChunks(post, typedArrayBytes(m.positions), (data) => ({
        type: 'model-chunk',
        id,
        meshIndex: i,
        field: 'pos',
        data,
      }));
      if (m.normals) {
        sendChunks(post, typedArrayBytes(m.normals), (data) => ({
          type: 'model-chunk',
          id,
          meshIndex: i,
          field: 'norm',
          data,
        }));
      }
      if (m.uvs) {
        sendChunks(post, typedArrayBytes(m.uvs), (data) => ({
          type: 'model-chunk',
          id,
          meshIndex: i,
          field: 'uv',
          data,
        }));
      }
      if (m.colors) {
        sendChunks(post, typedArrayBytes(m.colors), (data) => ({
          type: 'model-chunk',
          id,
          meshIndex: i,
          field: 'col',
          data,
        }));
      }
      if (m.indices) {
        sendChunks(post, typedArrayBytes(m.indices), (data) => ({
          type: 'model-chunk',
          id,
          meshIndex: i,
          field: 'idx',
          data,
        }));
      }
    }
    for (let ti = 0; ti < scene.textures.length; ti++) {
      const tex = scene.textures[ti]!;
      sendChunks(post, tex.bytes, (data) => ({
        type: 'model-texture-chunk',
        id,
        index: ti,
        mimeType: tex.mimeType,
        data,
      }));
    }
    post({ type: 'model-end', id });
  }, [frameReady, scene]);

  useEffect(() => {
    if (frameReady) frameRef.current?.postMessage({ type: 'wireframe', value: wireframe });
  }, [frameReady, wireframe]);

  useEffect(() => {
    if (frameReady) frameRef.current?.postMessage({ type: 'grid', value: showGrid });
  }, [frameReady, showGrid]);

  useEffect(() => {
    if (frameReady) frameRef.current?.postMessage({ type: 'autoRotate', value: autoRotate });
  }, [frameReady, autoRotate]);

  useEffect(() => {
    if (frameReady) frameRef.current?.postMessage({ type: 'theme', theme: viewerTheme });
  }, [frameReady, viewerTheme]);

  const handleMessage = useCallback(
    (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const msg = value as Record<string, unknown>;
      if (msg.type === 'frame-ready') {
        setFrameReady(true);
      } else if (msg.type === 'model-ready' && msg.id === transferId.current) {
        onReady();
      } else if (msg.type === 'model-error') {
        onError(msg.reason === 'webgl' ? 'webgl' : 'render');
      }
    },
    [onError, onReady],
  );

  if (!HostHtmlFrame) return null;
  return (
    <HostHtmlFrame
      ref={frameRef}
      html={html}
      fill
      scrollEnabled={false}
      testID="model-html-frame"
      onMessage={handleMessage}
      onError={() => onError('render')}
    />
  );
}
