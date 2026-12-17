import * as PaseoClient from '@getpaseo/plugin/client';
import type { PluginFile, PluginFilePanelProps } from '@getpaseo/plugin/client';
import type { PluginRpcContract, RpcInput, RpcOutput } from '@getpaseo/plugin';
import * as PaseoUI from '@getpaseo/plugin/client/ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView as RNScrollView, Text, View } from 'react-native';
import {
  formatBytes,
  formatCount,
  maxPreviewBytes,
  mediaFormat,
  type MediaKind,
  type PreviewTransport,
} from '../shared/media';
import { ModelParseError, parseModel3D, type ModelScene } from '../shared/model3d';
import { isInvokeStringLimitError, readMediaChunkRpc, statMediaRpc } from '../shared/rpc';
import {
  clampVolume,
  stepPlaybackSpeed,
  type MediaShortcutCommand,
  type ModelShortcutCommand,
} from '../shared/shortcuts';
import { FrameMediaPlayer, FrameModelViewer, hasHtmlFrame } from './frame';
import { observeFile, type ChunkReader, type FileState } from './load';
import { useCopy } from './messages';
import {
  WebModelViewer,
  WebPlayer,
  createMediaObjectUrl,
  revokeMediaObjectUrl,
  type MediaHandle,
  type MediaPlaybackState,
  type ModelHandle,
  type ViewerTheme,
} from './web';

type HostUseActionScope = (name: string, options?: { active?: boolean }) => unknown;
type HostUseRpc = <Contract extends PluginRpcContract>(
  contract: Contract,
) => (input: RpcInput<Contract>) => Promise<RpcOutput<Contract>>;

function usePaneShortcutsActive(scopeName: string, active: boolean): boolean {
  const hostHook = (PaseoClient as Record<string, unknown>).useActionScope as
    | HostUseActionScope
    | undefined;
  if (typeof hostHook === 'function') {
    return hostHook(scopeName, { active }) !== null;
  }
  return active;
}

function useOptionalRpc<Contract extends PluginRpcContract>(
  contract: Contract,
): ((input: RpcInput<Contract>) => Promise<RpcOutput<Contract>>) | undefined {
  const hostHook = (PaseoClient as Record<string, unknown>).useRpc as HostUseRpc | undefined;
  if (typeof hostHook === 'function') {
    return hostHook(contract);
  }
  return undefined;
}

export function MediaPanel(props: PluginFilePanelProps) {
  // A different file gets an entirely new player, controls and read lifecycle.
  return <FilePreview key={props.file.path} {...props} />;
}

function getHostScrollView(): typeof RNScrollView {
  const candidate = (PaseoUI as Record<string, unknown>).ScrollView;
  return typeof candidate === 'function' || (typeof candidate === 'object' && candidate !== null)
    ? (candidate as typeof RNScrollView)
    : RNScrollView;
}

function resolveViewerTheme(colors: PluginFilePanelProps['theme']['colors']): ViewerTheme {
  const isDark = parseInt(colors.surface0.replace('#', '').slice(0, 2), 16) < 128;
  return {
    colorScheme: isDark ? 'dark' : 'light',
    surface0: colors.surface0,
    surface1: colors.surface1,
    foreground: colors.foreground,
    foregroundMuted: colors.foregroundMuted,
    accent: colors.accent,
  };
}

function FilePreview({ file, workspaceId, theme, layout }: PluginFilePanelProps) {
  const t = useCopy(),
    colors = theme.colors;
  const isWeb = Platform.OS === 'web';
  const mobileFrameAvailable = !isWeb && hasHtmlFrame();
  const canPreview = isWeb || mobileFrameAvailable;
  const transport: PreviewTransport = isWeb ? 'web' : 'frame';
  const statMedia = useOptionalRpc(statMediaRpc);
  const readMediaChunk = useOptionalRpc(readMediaChunkRpc);
  const hasChunkRpc = Boolean(statMedia && readMediaChunk);
  const rpcRef = useRef<{
    stat?: typeof statMedia;
    readChunk?: typeof readMediaChunk;
  }>({});
  rpcRef.current.stat = statMedia;
  rpcRef.current.readChunk = readMediaChunk;
  const chunkReader = useMemo<ChunkReader | undefined>(
    () =>
      hasChunkRpc
        ? {
            stat: (input) => rpcRef.current.stat!(input),
            readChunk: (input) => rpcRef.current.readChunk!(input),
          }
        : undefined,
    [hasChunkRpc],
  );
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ file: PluginFile; attempt: number; state: FileState }>();
  useEffect(() => {
    if (!canPreview) return;
    return observeFile(file, (state) => setLoaded({ file, attempt, state }), {
      transport,
      workspaceId,
      chunkReader,
      createObjectUrl: isWeb ? createMediaObjectUrl : undefined,
      revokeObjectUrl: isWeb ? revokeMediaObjectUrl : undefined,
    });
  }, [file, attempt, canPreview, transport, workspaceId, chunkReader, isWeb]);
  const state: FileState =
    loaded?.file === file && loaded.attempt === attempt ? loaded.state : { status: 'loading' };
  const format = mediaFormat(file.extension);
  let heading: string | undefined, detail: string | undefined;
  if (!canPreview) {
    heading = t('mobile');
    detail = t('mobileDetail');
  } else if (state.status === 'error') {
    heading = t('readingError');
    detail = isInvokeStringLimitError(state.message) ? t('invokeStringLimitDetail') : state.message;
  } else if (state.status === 'blocked') {
    const limit = state.limit ?? maxPreviewBytes(format?.[0] ?? 'video', transport);
    heading =
      state.reason === 'large' ? t('large', { limit: formatBytes(limit) }) : t(state.reason);
    if (state.reason === 'large') detail = t('largeDetail');
  }
  const loadingText =
    state.status === 'loading' &&
    typeof state.totalBytes === 'number' &&
    state.totalBytes > 0 &&
    typeof state.loadedBytes === 'number'
      ? t('loadingProgress', {
          percent: Math.min(100, Math.round((state.loadedBytes / state.totalBytes) * 100)),
          loaded: formatBytes(state.loadedBytes),
          total: formatBytes(state.totalBytes),
        })
      : t('loading');

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        backgroundColor: colors.surface0,
        padding: layout.compact ? 8 : 12,
        gap: 8,
      }}
    >
      {heading ? (
        <View
          style={{
            flex: 1,
            justifyContent: 'center',
            alignItems: 'center',
            gap: 12,
            paddingHorizontal: 16,
          }}
        >
          <Text accessibilityRole="alert" style={{ color: colors.foreground, textAlign: 'center' }}>
            {heading}
          </Text>
          {detail && (
            <Text style={{ color: colors.foregroundMuted, textAlign: 'center', maxWidth: 540 }}>
              {detail}
            </Text>
          )}
          {canPreview && (
            <Action
              title={t('retry')}
              colors={colors}
              compact={layout.compact}
              bordered
              onPress={() => setAttempt((n) => n + 1)}
            />
          )}
        </View>
      ) : state.status === 'ready' && format && format[0] !== 'model' ? (
        <Playback
          key={`${attempt}:${state.url}`}
          source={{ mode: 'url', url: state.url }}
          format={format as readonly ['video' | 'audio', string]}
          name={file.name}
          theme={theme}
          compact={layout.compact}
        />
      ) : state.status === 'ready-bytes' && format && format[0] !== 'model' ? (
        <Playback
          key={`${attempt}:bytes:${state.bytes.byteLength}`}
          source={{ mode: 'bytes', bytes: state.bytes }}
          format={format as readonly ['video' | 'audio', string]}
          name={file.name}
          theme={theme}
          compact={layout.compact}
        />
      ) : state.status === 'ready-bytes' && format && format[0] === 'model' ? (
        <ModelPreview
          key={`${attempt}:model:${state.bytes.byteLength}`}
          bytes={state.bytes}
          extension={file.extension}
          name={file.name}
          size={file.size}
          theme={theme}
          compact={layout.compact}
          transport={transport}
          onRetry={() => setAttempt((n) => n + 1)}
        />
      ) : (
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
          <Text style={{ color: colors.foregroundMuted }}>{loadingText}</Text>
        </View>
      )}
    </View>
  );
}

type Colors = PluginFilePanelProps['theme']['colors'];
function Action({
  title,
  label = title,
  colors,
  compact = false,
  bordered = false,
  onPress,
  selected,
  disabled,
}: {
  title: string;
  label?: string;
  colors: Colors;
  compact?: boolean;
  bordered?: boolean;
  onPress(): void;
  selected?: boolean;
  disabled?: boolean;
}) {
  const showSurface = bordered || compact;
  const borderColor = selected ? colors.accent : (colors.border ?? colors.surface2);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: compact ? 38 : 30,
        paddingVertical: compact ? 8 : 6,
        paddingHorizontal: compact ? 12 : 10,
        borderRadius: 6,
        justifyContent: 'center',
        alignItems: 'center',
        flexShrink: 0,
        backgroundColor:
          selected || pressed ? colors.surface2 : showSurface ? colors.surface1 : 'transparent',
        ...(showSurface ? { borderWidth: 1, borderColor } : {}),
        opacity: disabled ? 0.5 : 1,
      })}
    >
      <Text
        numberOfLines={1}
        style={{
          color: selected ? colors.accent : colors.foreground,
          fontSize: 13,
          fontWeight: selected ? '600' : '400',
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function Playback({
  source,
  format,
  name,
  theme,
  compact,
}: {
  source: { mode: 'url'; url: string } | { mode: 'bytes'; bytes: Uint8Array };
  format: readonly [Exclude<MediaKind, 'model'>, string];
  name: string;
  theme: PluginFilePanelProps['theme'];
  compact: boolean;
}) {
  const t = useCopy(),
    colors = theme.colors;
  const [loop, setLoop] = useState(false),
    [rate, setRate] = useState(1),
    [failed, setFailed] = useState(false);
  const [osdText, setOsdText] = useState<string | null>(null);
  const [playbackState, setPlaybackState] = useState<MediaPlaybackState>({
    paused: true,
    muted: false,
    volume: 1,
  });
  const controlsRef = useRef<MediaHandle | null>(null);
  const playbackStateRef = useRef(playbackState);
  playbackStateRef.current = playbackState;
  const rateRef = useRef(rate);
  rateRef.current = rate;
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const osdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewerTheme = useMemo(() => resolveViewerTheme(colors), [colors]);
  const handleReady = useCallback(() => {}, []);
  const handleError = useCallback(() => setFailed(true), []);
  const shortcutsEnabled = usePaneShortcutsActive('media-preview.playback', !failed);

  useEffect(() => {
    return () => {
      if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    };
  }, []);

  const flashOsd = useCallback((text: string) => {
    setOsdText(text);
    if (osdTimerRef.current) clearTimeout(osdTimerRef.current);
    osdTimerRef.current = setTimeout(() => {
      osdTimerRef.current = null;
      setOsdText(null);
    }, 950);
  }, []);

  const handleShortcutCommand = useCallback(
    (command: MediaShortcutCommand) => {
      switch (command.type) {
        case 'toggle-play': {
          const willPlay = playbackStateRef.current.paused;
          controlsRef.current?.togglePlay();
          flashOsd(willPlay ? t('osdPlay') : t('osdPause'));
          break;
        }
        case 'seek': {
          controlsRef.current?.seek(command.delta);
          flashOsd(command.delta > 0 ? `+${command.delta} s` : `−${Math.abs(command.delta)} s`);
          break;
        }
        case 'seek-fraction': {
          controlsRef.current?.seekToFraction(command.fraction);
          flashOsd(t('osdSeekPercent', { percent: Math.round(command.fraction * 100) }));
          break;
        }
        case 'frame-step': {
          controlsRef.current?.stepFrame(command.direction);
          flashOsd(command.direction < 0 ? t('osdPrevFrame') : t('osdNextFrame'));
          break;
        }
        case 'volume': {
          const cur = playbackStateRef.current;
          const base = cur.muted && command.delta > 0 ? 0 : cur.volume;
          const next = clampVolume(base + command.delta);
          controlsRef.current?.adjustVolume(command.delta);
          flashOsd(
            next === 0 ? t('osdMuted') : t('osdVolume', { percent: Math.round(next * 100) }),
          );
          break;
        }
        case 'toggle-mute': {
          const cur = playbackStateRef.current;
          const willMute = !cur.muted && cur.volume > 0;
          controlsRef.current?.toggleMute();
          flashOsd(
            willMute
              ? t('osdMuted')
              : t('osdVolume', { percent: Math.round((cur.volume || 0.5) * 100) }),
          );
          break;
        }
        case 'toggle-fullscreen': {
          controlsRef.current?.toggleFullscreen();
          break;
        }
        case 'toggle-loop': {
          const nextLoop = !loopRef.current;
          setLoop(nextLoop);
          flashOsd(nextLoop ? t('osdLoopOn') : t('osdLoopOff'));
          break;
        }
        case 'speed-step': {
          const nextRate = stepPlaybackSpeed(rateRef.current, command.direction);
          setRate(nextRate);
          flashOsd(t('osdSpeed', { rate: nextRate }));
          break;
        }
        case 'speed-reset': {
          setRate(1);
          flashOsd(t('osdSpeed', { rate: 1 }));
          break;
        }
      }
    },
    [flashOsd, t],
  );

  return (
    <View style={{ flex: 1, minHeight: 90, justifyContent: 'center', gap: 12 }}>
      {failed ? (
        <View style={{ gap: 12, alignItems: 'center', paddingHorizontal: 16 }}>
          <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>
            {t('decodeError')}
          </Text>
          <Text style={{ color: colors.foregroundMuted, textAlign: 'center', maxWidth: 540 }}>
            {t('decodeDetail')}
          </Text>
          <Action
            title={t('retry')}
            colors={colors}
            compact={compact}
            bordered
            onPress={() => setFailed(false)}
          />
        </View>
      ) : source.mode === 'url' ? (
        <WebPlayer
          url={source.url}
          kind={format[0]}
          mimeType={format[1]}
          label={name}
          loop={loop}
          rate={rate}
          colorScheme={viewerTheme.colorScheme}
          backgroundColor={colors.surface0}
          controlsRef={controlsRef}
          shortcutsEnabled={shortcutsEnabled}
          osdText={osdText}
          onReady={handleReady}
          onPlaybackStateChange={setPlaybackState}
          onShortcutCommand={handleShortcutCommand}
          onError={handleError}
        />
      ) : (
        <FrameMediaPlayer
          bytes={source.bytes}
          kind={format[0]}
          mimeType={format[1]}
          label={name}
          loop={loop}
          rate={rate}
          viewerTheme={viewerTheme}
          controlsRef={controlsRef}
          onReady={handleReady}
          onPlaybackStateChange={setPlaybackState}
          onShortcutCommand={handleShortcutCommand}
          onError={handleError}
        />
      )}
    </View>
  );
}

function ModelPreview({
  bytes,
  extension,
  name,
  size,
  theme,
  compact,
  transport,
  onRetry,
}: {
  bytes: Uint8Array;
  extension: string;
  name: string;
  size: number;
  theme: PluginFilePanelProps['theme'];
  compact: boolean;
  transport: PreviewTransport;
  onRetry(): void;
}) {
  const t = useCopy(),
    colors = theme.colors;
  const HostScrollView = getHostScrollView();
  const [wireframe, setWireframe] = useState(false);
  const [showGrid, setShowGrid] = useState(true);
  const [autoRotate, setAutoRotate] = useState(false);
  const [ready, setReady] = useState(false);
  const [renderError, setRenderError] = useState<'webgl' | 'render' | null>(null);
  const controlsRef = useRef<ModelHandle | null>(null);
  const viewerTheme = useMemo(() => resolveViewerTheme(colors), [colors]);

  const parsed = useMemo<{ scene: ModelScene; error: null } | { scene: null; error: Error }>(() => {
    try {
      return { scene: parseModel3D(bytes, extension), error: null };
    } catch (error) {
      return {
        scene: null,
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  }, [bytes, extension]);

  const handleReady = useCallback(() => setReady(true), []);
  const handleError = useCallback((reason: 'webgl' | 'render') => setRenderError(reason), []);
  const modelShortcutsEnabled = usePaneShortcutsActive(
    'media-preview.model',
    ready && !renderError,
  );
  const handleModelShortcut = useCallback((command: ModelShortcutCommand) => {
    if (command.type === 'toggle-wireframe') setWireframe((v) => !v);
    else if (command.type === 'toggle-grid') setShowGrid((v) => !v);
    else if (command.type === 'toggle-auto-rotate') setAutoRotate((v) => !v);
  }, []);

  let errorDetail: string | undefined;
  if (parsed.error) {
    if (parsed.error instanceof ModelParseError) {
      if (parsed.error.code === 'unsupported-compression') errorDetail = t('modelCompression');
      else if (parsed.error.code === 'external-resources') errorDetail = t('modelExternal');
      else if (parsed.error.code === 'too-complex') errorDetail = t('modelTooComplex');
      else errorDetail = t('modelDetail');
    } else {
      errorDetail = t('modelDetail');
    }
  } else if (renderError) {
    errorDetail = renderError === 'webgl' ? t('modelWebglError') : t('modelDetail');
  }

  const scene = parsed.scene;
  const hasTriangles = Boolean(scene && scene.stats.triangles > 0);
  const geometryLabel = scene
    ? scene.stats.triangles > 0
      ? t('triangles', { amount: formatCount(scene.stats.triangles) })
      : scene.stats.points > 0
        ? t('points', { amount: formatCount(scene.stats.points) })
        : t('lines', { amount: formatCount(scene.stats.lines) })
    : null;
  const skippedTextures = Boolean(scene?.warnings.includes('external-textures-skipped'));

  const controls = (
    <>
      <Action
        title={t('resetView')}
        colors={colors}
        compact={compact}
        disabled={!ready || Boolean(errorDetail)}
        onPress={() => controlsRef.current?.resetView()}
      />
      {hasTriangles && (
        <Action
          title={t('wireframe')}
          colors={colors}
          compact={compact}
          selected={wireframe}
          disabled={!ready || Boolean(errorDetail)}
          onPress={() => setWireframe((v) => !v)}
        />
      )}
      <Action
        title={t('grid')}
        colors={colors}
        compact={compact}
        selected={showGrid}
        disabled={!ready || Boolean(errorDetail)}
        onPress={() => setShowGrid((v) => !v)}
      />
      <Action
        title={t('autoRotate')}
        colors={colors}
        compact={compact}
        selected={autoRotate}
        disabled={!ready || Boolean(errorDetail)}
        onPress={() => setAutoRotate((v) => !v)}
      />
    </>
  );

  const meta = (
    <>
      {!ready && !errorDetail && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t('loadingModel')}</Text>
      )}
      {skippedTextures && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {t('modelExternalTextures')}
        </Text>
      )}
      {geometryLabel && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{geometryLabel}</Text>
      )}
      {scene && scene.stats.meshes > 1 && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {t('meshes', { count: scene.stats.meshes })}
        </Text>
      )}
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{formatBytes(size)}</Text>
    </>
  );

  return (
    <View style={{ flex: 1, minHeight: 0, gap: 8 }}>
      <View style={{ flex: 1, minHeight: 160, justifyContent: 'center', gap: 12 }}>
        {errorDetail || !scene ? (
          <View style={{ gap: 12, alignItems: 'center', paddingHorizontal: 16 }}>
            <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>
              {t('modelError')}
            </Text>
            <Text style={{ color: colors.foregroundMuted, textAlign: 'center', maxWidth: 540 }}>
              {errorDetail ?? t('modelDetail')}
            </Text>
            <Action
              title={t('retry')}
              colors={colors}
              compact={compact}
              bordered
              onPress={onRetry}
            />
          </View>
        ) : transport === 'web' ? (
          <WebModelViewer
            scene={scene}
            label={t('modelLabel', { name })}
            wireframe={wireframe}
            showGrid={showGrid}
            autoRotate={autoRotate}
            viewerTheme={viewerTheme}
            controlsRef={controlsRef}
            shortcutsEnabled={modelShortcutsEnabled}
            onShortcutCommand={handleModelShortcut}
            onReady={handleReady}
            onError={handleError}
          />
        ) : (
          <FrameModelViewer
            scene={scene}
            label={t('modelLabel', { name })}
            wireframe={wireframe}
            showGrid={showGrid}
            autoRotate={autoRotate}
            viewerTheme={viewerTheme}
            controlsRef={controlsRef}
            onReady={handleReady}
            onError={handleError}
          />
        )}
      </View>
      {compact ? (
        <View
          style={{
            gap: 8,
            paddingTop: 8,
            borderTopWidth: 1,
            borderTopColor: colors.border ?? colors.surface2,
          }}
        >
          <HostScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0 }}
            contentContainerStyle={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
          >
            {controls}
          </HostScrollView>
          <View
            style={{
              flexDirection: 'row',
              flexWrap: 'wrap',
              gap: 12,
              alignItems: 'center',
              paddingHorizontal: 2,
            }}
          >
            {meta}
          </View>
        </View>
      ) : (
        <View
          style={{
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
          }}
        >
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 2, alignItems: 'center' }}>
            {controls}
          </View>
          <View
            style={{
              flexDirection: 'row',
              flexWrap: 'wrap',
              gap: 16,
              alignItems: 'center',
              paddingHorizontal: 10,
              paddingVertical: 7,
            }}
          >
            {meta}
          </View>
        </View>
      )}
    </View>
  );
}
