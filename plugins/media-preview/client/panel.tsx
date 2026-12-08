import type { PluginFile, PluginFilePanelProps } from '@getpaseo/plugin/client';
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
import { FrameMediaPlayer, FrameModelViewer, hasHtmlFrame } from './frame';
import { observeFile, type FileState } from './load';
import { useCopy } from './messages';
import {
  WebModelViewer,
  WebPlayer,
  type MediaHandle,
  type ModelHandle,
  type ViewerTheme,
} from './web';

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

function FilePreview({ file, theme, layout }: PluginFilePanelProps) {
  const t = useCopy(),
    colors = theme.colors;
  const isWeb = Platform.OS === 'web';
  const mobileFrameAvailable = !isWeb && hasHtmlFrame();
  const canPreview = isWeb || mobileFrameAvailable;
  const transport: PreviewTransport = isWeb ? 'web' : 'frame';
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ file: PluginFile; attempt: number; state: FileState }>();
  useEffect(() => {
    if (!canPreview) return;
    return observeFile(file, (state) => setLoaded({ file, attempt, state }), { transport });
  }, [file, attempt, canPreview, transport]);
  const state =
    loaded?.file === file && loaded.attempt === attempt
      ? loaded.state
      : ({ status: 'loading' } as const);
  const format = mediaFormat(file.extension);
  let heading: string | undefined, detail: string | undefined;
  if (!canPreview) {
    heading = t('mobile');
    detail = t('mobileDetail');
  } else if (state.status === 'error') {
    heading = t('readingError');
    detail = state.message;
  } else if (state.status === 'blocked') {
    const limit = state.limit ?? maxPreviewBytes(format?.[0] ?? 'video', transport);
    heading =
      state.reason === 'large' ? t('large', { limit: formatBytes(limit) }) : t(state.reason);
    if (state.reason === 'large') detail = t('largeDetail');
  }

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
          size={file.size}
          theme={theme}
          compact={layout.compact}
        />
      ) : state.status === 'ready-bytes' && format && format[0] !== 'model' ? (
        <Playback
          key={`${attempt}:bytes:${state.bytes.byteLength}`}
          source={{ mode: 'bytes', bytes: state.bytes }}
          format={format as readonly ['video' | 'audio', string]}
          name={file.name}
          size={file.size}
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
          <Text style={{ color: colors.foregroundMuted }}>{t('loading')}</Text>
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
  size,
  theme,
  compact,
}: {
  source: { mode: 'url'; url: string } | { mode: 'bytes'; bytes: Uint8Array };
  format: readonly [Exclude<MediaKind, 'model'>, string];
  name: string;
  size: number;
  theme: PluginFilePanelProps['theme'];
  compact: boolean;
}) {
  const t = useCopy(),
    colors = theme.colors;
  const HostScrollView = getHostScrollView();
  const [loop, setLoop] = useState(false),
    [rate, setRate] = useState(1),
    [failed, setFailed] = useState(false);
  const [info, setInfo] = useState<{ duration: number; width: number; height: number }>();
  const controlsRef = useRef<MediaHandle | null>(null);
  const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const viewerTheme = useMemo(() => resolveViewerTheme(colors), [colors]);
  const handleError = useCallback(() => setFailed(true), []);

  const controls = (
    <>
      <Action
        title={t('back')}
        label="−10 s"
        colors={colors}
        compact={compact}
        disabled={!info || failed}
        onPress={() => controlsRef.current?.seek(-10)}
      />
      <Action
        title={t('forward')}
        label="+10 s"
        colors={colors}
        compact={compact}
        disabled={!info || failed}
        onPress={() => controlsRef.current?.seek(10)}
      />
      <Action
        title={t('loop')}
        colors={colors}
        compact={compact}
        selected={loop}
        onPress={() => setLoop((v) => !v)}
      />
      <Action
        title={`${t('speed')} ${rate}×`}
        label={`${rate}×`}
        colors={colors}
        compact={compact}
        onPress={() => setRate(speeds[(speeds.indexOf(rate) + 1) % speeds.length])}
      />
    </>
  );

  const meta = (
    <>
      {!info && !failed && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t('loadingPlayer')}</Text>
      )}
      {!!info?.width && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {info.width} × {info.height}
        </Text>
      )}
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{formatBytes(size)}</Text>
    </>
  );

  return (
    <View style={{ flex: 1, minHeight: 0, gap: 8 }}>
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
              onPress={() => {
                setFailed(false);
                setInfo(undefined);
              }}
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
            onReady={setInfo}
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
            onReady={setInfo}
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
