import { useRpc, type PluginTimelineItemProps } from '@getpaseo/plugin/client';
import * as PaseoUI from '@getpaseo/plugin/client/ui';
import { Icon, Modal, copyText, useToast, type HtmlFrameHandle } from '@getpaseo/plugin/client/ui';
import { useQuery } from '@tanstack/react-query';
import { type ComponentType, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView as RNScrollView,
  Text,
  View,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import {
  getRuntimeRpc,
  getVisualRpc,
  type RuntimeEngine,
  type VisualFormat,
  type VisualTimelineData,
} from '../shared/contracts';
import { useCopy } from './messages';
import { loadRuntimeCached, postRuntimeToFrame } from './runtime-cache';
import { buildVisualFrameHtml, type VisualFrameTheme } from './web';

type HtmlFrameComponent = typeof PaseoUI.HtmlFrame;

function getHostHtmlFrame(): HtmlFrameComponent | undefined {
  const candidate = (PaseoUI as Record<string, unknown>).HtmlFrame;
  return typeof candidate === 'function' || (typeof candidate === 'object' && candidate !== null)
    ? (candidate as HtmlFrameComponent)
    : undefined;
}

function getHostScrollView(): typeof RNScrollView {
  const candidate = (PaseoUI as Record<string, unknown>).ScrollView;
  return typeof candidate === 'function' || (typeof candidate === 'object' && candidate !== null)
    ? (candidate as typeof RNScrollView)
    : RNScrollView;
}

function resolveFrameTheme(colors: PluginTimelineItemProps['theme']['colors']): VisualFrameTheme {
  const hex = colors.surface0.replace('#', '');
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  const lum = Number.isFinite(r + g + b) ? 0.299 * r + 0.587 * g + 0.114 * b : 255;
  return {
    colorScheme: lum < 128 ? 'dark' : 'light',
    surface0: colors.surface0,
    surface1: colors.surface1,
    surface2: colors.surface2,
    border: colors.border ?? colors.surface2,
    foreground: colors.foreground,
    foregroundMuted: colors.foregroundMuted,
    accent: colors.accent,
  };
}

function requiredRuntimeForFormat(format: VisualFormat): RuntimeEngine | null {
  switch (format) {
    case 'latex':
      return 'katex-css';
    case 'mermaid':
      return 'mermaid';
    case 'infographic':
      return 'infographic';
    case 'svg':
      return null;
  }
}

function iconForFormat(format: VisualFormat): string {
  switch (format) {
    case 'mermaid':
      return 'GitBranch';
    case 'latex':
      return 'Sigma';
    case 'svg':
      return 'Shapes';
    case 'infographic':
      return 'LayoutGrid';
  }
}

function formatMessageKey(format: VisualFormat) {
  switch (format) {
    case 'mermaid':
      return 'formatMermaid' as const;
    case 'latex':
      return 'formatLatex' as const;
    case 'svg':
      return 'formatSvg' as const;
    case 'infographic':
      return 'formatInfographic' as const;
  }
}

interface VisualFrameProps {
  hostId: string;
  format: VisualFormat;
  title?: string;
  content: string;
  renderedHtml?: string;
  frameTheme: VisualFrameTheme;
  scale: number;
  expanded?: boolean;
  onRenderedSvg?: (svg: string | null) => void;
  onRenderError?: (message: string | null) => void;
}

function VisualFrame({
  hostId,
  format,
  title,
  content,
  renderedHtml,
  frameTheme,
  scale,
  expanded = false,
  onRenderedSvg,
  onRenderError,
}: VisualFrameProps) {
  const HostHtmlFrame = getHostHtmlFrame();
  const fetchRuntime = useRpc(getRuntimeRpc);
  const frameRef = useRef<HtmlFrameHandle | null>(null);
  const [frameReady, setFrameReady] = useState(false);
  const [height, setHeight] = useState(format === 'latex' ? 96 : 260);
  const sentEnginesRef = useRef<Set<string>>(new Set());
  const initialThemeRef = useRef(frameTheme);
  const html = useMemo(
    () => buildVisualFrameHtml(initialThemeRef.current, title || format, expanded),
    [title, format, expanded],
  );

  const onRenderedSvgRef = useRef(onRenderedSvg);
  const onRenderErrorRef = useRef(onRenderError);
  const fetchRuntimeRef = useRef(fetchRuntime);
  onRenderedSvgRef.current = onRenderedSvg;
  onRenderErrorRef.current = onRenderError;
  fetchRuntimeRef.current = fetchRuntime;

  const sendRuntime = useCallback(
    async (engine: RuntimeEngine, encoding: 'gzip' | 'utf8') => {
      const key = `${engine}:${encoding}`;
      if (sentEnginesRef.current.has(key)) return;
      sentEnginesRef.current.add(key);
      try {
        const bytes = await loadRuntimeCached(hostId, engine, encoding, fetchRuntimeRef.current);
        const post = (msg: unknown) => frameRef.current?.postMessage(msg);
        postRuntimeToFrame(post, engine, encoding, bytes);
      } catch (err) {
        sentEnginesRef.current.delete(key);
        onRenderErrorRef.current?.(err instanceof Error ? err.message : String(err));
      }
    },
    [hostId],
  );

  useEffect(() => {
    if (!frameReady) return;
    onRenderErrorRef.current?.(null);
    const engine = requiredRuntimeForFormat(format);
    if (engine) {
      void sendRuntime(engine, 'gzip');
    }
    frameRef.current?.postMessage({
      type: 'render',
      format,
      content,
      renderedHtml,
      title,
    });
  }, [frameReady, format, content, renderedHtml, title, sendRuntime]);

  useEffect(() => {
    if (!frameReady) return;
    frameRef.current?.postMessage({ type: 'theme', theme: frameTheme });
  }, [frameReady, frameTheme]);

  useEffect(() => {
    if (!frameReady) return;
    frameRef.current?.postMessage({ type: 'zoom', scale });
  }, [frameReady, scale]);

  const handleMessage = useCallback(
    (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const msg = value as Record<string, unknown>;
      if (msg.type === 'frame-ready') {
        sentEnginesRef.current.clear();
        setFrameReady(true);
      } else if (msg.type === 'height' && typeof msg.height === 'number' && !expanded) {
        const clamped = Math.max(80, Math.min(680, Math.ceil(msg.height)));
        setHeight(clamped);
      } else if (msg.type === 'rendered') {
        onRenderErrorRef.current?.(null);
        onRenderedSvgRef.current?.(typeof msg.svg === 'string' ? msg.svg : null);
      } else if (msg.type === 'render-error') {
        onRenderErrorRef.current?.(typeof msg.message === 'string' ? msg.message : 'Render error');
      } else if (msg.type === 'need-utf8-runtime' && typeof msg.engine === 'string') {
        const eng = msg.engine as RuntimeEngine;
        if (eng === 'katex-css' || eng === 'mermaid' || eng === 'infographic') {
          void sendRuntime(eng, 'utf8');
        }
      }
    },
    [expanded, sendRuntime],
  );

  if (!HostHtmlFrame) return null;

  return (
    <HostHtmlFrame
      ref={frameRef}
      html={html}
      fill={expanded}
      height={expanded ? undefined : height}
      autoHeight={expanded ? false : { min: 80, max: 680 }}
      scrollEnabled={expanded ? true : undefined}
      testID={expanded ? 'ai-visual-frame-expanded' : 'ai-visual-frame'}
      onMessage={handleMessage}
      onError={(ev) => {
        if (ev.type === 'script' || ev.type === 'load') {
          onRenderError?.(ev.message);
        }
      }}
    />
  );
}

interface ActionButtonProps {
  label: string;
  icon?: string;
  text?: string;
  active?: boolean;
  disabled?: boolean;
  compact: boolean;
  colors: PluginTimelineItemProps['theme']['colors'];
  onPress(): void;
}

function ToolbarButton({
  label,
  icon,
  text,
  active,
  disabled,
  compact,
  colors,
  onPress,
}: ActionButtonProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
        minHeight: compact ? 32 : 26,
        minWidth: compact ? 32 : 26,
        paddingHorizontal: text ? 8 : 6,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: active || pressed ? colors.surface2 : 'transparent',
        opacity: disabled ? 0.45 : 1,
      })}
    >
      {icon ? (
        <Icon name={icon} size={13} color={active ? colors.accent : colors.foregroundMuted} />
      ) : null}
      {text ? (
        <Text
          numberOfLines={1}
          style={{
            fontSize: 12,
            fontWeight: active ? '600' : '500',
            color: active ? colors.accent : colors.foregroundMuted,
          }}
        >
          {text}
        </Text>
      ) : null}
    </Pressable>
  );
}

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const;

function nextZoom(current: number, dir: -1 | 1): number {
  let idx = ZOOM_STEPS.indexOf(current as (typeof ZOOM_STEPS)[number]);
  if (idx < 0) idx = 2;
  return ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + dir))]!;
}

export const VisualTimelineCard: ComponentType<PluginTimelineItemProps<VisualTimelineData>> =
  function VisualTimelineCard({ item, theme, host, layout }) {
    const t = useCopy();
    const toast = useToast();
    const fetchVisual = useRpc(getVisualRpc);
    const HostScrollView = getHostScrollView();
    const hasHtmlFrame = getHostHtmlFrame() !== undefined;
    const data = item.data;
    const colors = theme.colors;

    const [showSource, setShowSource] = useState(false);
    const [expanded, setExpanded] = useState(false);
    const [scale, setScale] = useState(1);
    const [modalScale, setModalScale] = useState(1);
    const [renderedSvg, setRenderedSvg] = useState<string | null>(null);
    const [renderError, setRenderError] = useState<string | null>(null);

    const needsFetch = Boolean(data.external && !data.content);
    const externalQuery = useQuery({
      queryKey: ['ai-visuals', host.id, data.visualId],
      enabled: needsFetch,
      staleTime: Infinity,
      queryFn: () => fetchVisual({ visualId: data.visualId }),
    });

    const content = data.content ?? externalQuery.data?.content;
    const renderedHtml = data.renderedHtml ?? externalQuery.data?.renderedHtml;
    const title = data.title ?? externalQuery.data?.title;
    const format = data.format;
    const frameTheme = useMemo(() => resolveFrameTheme(colors), [colors]);

    const handleCopySource = useCallback(async () => {
      if (!content) return;
      try {
        await copyText(content);
        toast.show(t('copiedSource'), { variant: 'success' });
      } catch {
        toast.error(t('copyFailed'));
      }
    }, [content, t, toast]);

    const handleCopySvg = useCallback(async () => {
      const svgText = renderedSvg ?? (format === 'svg' ? content : null);
      if (!svgText) return;
      try {
        await copyText(svgText);
        toast.show(t('copiedSvg'), { variant: 'success' });
      } catch {
        toast.error(t('copyFailed'));
      }
    }, [content, format, renderedSvg, t, toast]);

    const monoFont = layout.platform === 'ios' ? 'Menlo' : 'monospace';
    const styles = useMemo(
      () => ({
        card: {
          borderRadius: 10,
          backgroundColor: colors.surface0,
          borderWidth: 1,
          borderColor: colors.border ?? colors.surface2,
          overflow: 'hidden',
        } satisfies ViewStyle,
        header: {
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          backgroundColor: colors.surface1,
          borderBottomWidth: 1,
          borderBottomColor: colors.border ?? colors.surface2,
        } satisfies ViewStyle,
        titleGroup: {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 6,
          flex: 1,
          minWidth: 0,
        } satisfies ViewStyle,
        badge: {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 4,
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 999,
          backgroundColor: colors.surface2,
        } satisfies ViewStyle,
        badgeText: {
          fontSize: 11,
          fontWeight: '600',
          color: colors.foreground,
        } satisfies TextStyle,
        titleText: {
          fontSize: theme.fontSize?.sm ?? 13,
          fontWeight: '500',
          color: colors.foreground,
          flexShrink: 1,
        } satisfies TextStyle,
        actions: {
          flexDirection: 'row',
          alignItems: 'center',
          gap: 2,
          flexShrink: 0,
        } satisfies ViewStyle,
        sourceScroll: {
          maxHeight: 360,
          backgroundColor: colors.surface0,
        } satisfies ViewStyle,
        sourceText: {
          fontFamily: monoFont,
          fontSize: theme.fontSize?.code ?? 12,
          lineHeight: 18,
          color: colors.foreground,
          padding: 12,
        } satisfies TextStyle,
        messageBox: {
          padding: 16,
          gap: 8,
          alignItems: 'center',
          justifyContent: 'center',
        } satisfies ViewStyle,
        errorBanner: {
          paddingHorizontal: 12,
          paddingVertical: 8,
          backgroundColor: colors.surface1,
          borderBottomWidth: 1,
          borderBottomColor: colors.border ?? colors.surface2,
          gap: 2,
        } satisfies ViewStyle,
      }),
      [colors, monoFont, theme.fontSize],
    );

    const canCopySvg = Boolean(renderedSvg || (format === 'svg' && content));
    const formatLabel = t(formatMessageKey(format));

    return (
      <View testID="ai-visual-card" style={styles.card}>
        <View style={styles.header}>
          <View style={styles.titleGroup}>
            <View style={styles.badge}>
              <Icon name={iconForFormat(format)} size={12} color={colors.accent} />
              <Text style={styles.badgeText}>{formatLabel}</Text>
            </View>
            {title ? (
              <Text numberOfLines={1} style={styles.titleText}>
                {title}
              </Text>
            ) : null}
          </View>

          <View style={styles.actions}>
            {!layout.compact && !showSource && hasHtmlFrame && content ? (
              <>
                <ToolbarButton
                  label={t('zoomOut')}
                  icon="ZoomOut"
                  compact={layout.compact}
                  colors={colors}
                  disabled={scale <= ZOOM_STEPS[0]}
                  onPress={() => setScale((s) => nextZoom(s, -1))}
                />
                {scale !== 1 ? (
                  <ToolbarButton
                    label={t('zoomReset')}
                    text={`${Math.round(scale * 100)}%`}
                    compact={layout.compact}
                    colors={colors}
                    onPress={() => setScale(1)}
                  />
                ) : null}
                <ToolbarButton
                  label={t('zoomIn')}
                  icon="ZoomIn"
                  compact={layout.compact}
                  colors={colors}
                  disabled={scale >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!}
                  onPress={() => setScale((s) => nextZoom(s, 1))}
                />
              </>
            ) : null}

            <ToolbarButton
              label={showSource ? t('preview') : t('source')}
              icon={showSource ? 'Eye' : 'Code2'}
              text={layout.compact ? undefined : showSource ? t('preview') : t('source')}
              active={showSource}
              disabled={!content}
              compact={layout.compact}
              colors={colors}
              onPress={() => setShowSource((v) => !v)}
            />

            <ToolbarButton
              label={t('copySource')}
              icon="Copy"
              disabled={!content}
              compact={layout.compact}
              colors={colors}
              onPress={() => void handleCopySource()}
            />

            {canCopySvg ? (
              <ToolbarButton
                label={t('copySvg')}
                icon="FileCode2"
                compact={layout.compact}
                colors={colors}
                onPress={() => void handleCopySvg()}
              />
            ) : null}

            {hasHtmlFrame && content ? (
              <ToolbarButton
                label={t('expand')}
                icon="Maximize2"
                compact={layout.compact}
                colors={colors}
                onPress={() => {
                  setModalScale(1);
                  setExpanded(true);
                }}
              />
            ) : null}
          </View>
        </View>

        {renderError && !showSource ? (
          <View style={styles.errorBanner}>
            <Text
              accessibilityRole="alert"
              style={{ color: colors.statusDanger, fontSize: 12, fontWeight: '600' }}
            >
              {t('renderError')}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{renderError}</Text>
          </View>
        ) : null}

        {needsFetch && externalQuery.isPending ? (
          <View style={styles.messageBox}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t('loading')}</Text>
          </View>
        ) : !content ? (
          <View style={styles.messageBox}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t('notFound')}</Text>
          </View>
        ) : showSource ? (
          <HostScrollView style={styles.sourceScroll}>
            <Text selectable style={styles.sourceText}>
              {content}
            </Text>
          </HostScrollView>
        ) : !hasHtmlFrame ? (
          <View style={styles.messageBox}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 13, textAlign: 'center' }}>
              {t('noHtmlFrame')}
            </Text>
          </View>
        ) : (
          <VisualFrame
            hostId={host.id}
            format={format}
            title={title}
            content={content}
            renderedHtml={renderedHtml}
            frameTheme={frameTheme}
            scale={scale}
            onRenderedSvg={setRenderedSvg}
            onRenderError={setRenderError}
          />
        )}

        {expanded && hasHtmlFrame && content ? (
          <Modal
            title={title ? `${formatLabel}: ${title}` : formatLabel}
            open={expanded}
            onOpenChange={setExpanded}
          >
            <Modal.Content scrollable={false} style={{ flex: 1, minHeight: 420 }}>
              <View style={{ flex: 1, minHeight: 0 }}>
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'flex-end',
                    gap: 4,
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border ?? colors.surface2,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <ToolbarButton
                    label={t('zoomOut')}
                    icon="ZoomOut"
                    compact={layout.compact}
                    colors={colors}
                    disabled={modalScale <= ZOOM_STEPS[0]}
                    onPress={() => setModalScale((s) => nextZoom(s, -1))}
                  />
                  <ToolbarButton
                    label={t('zoomReset')}
                    text={`${Math.round(modalScale * 100)}%`}
                    compact={layout.compact}
                    colors={colors}
                    onPress={() => setModalScale(1)}
                  />
                  <ToolbarButton
                    label={t('zoomIn')}
                    icon="ZoomIn"
                    compact={layout.compact}
                    colors={colors}
                    disabled={modalScale >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!}
                    onPress={() => setModalScale((s) => nextZoom(s, 1))}
                  />
                  <ToolbarButton
                    label={t('copySource')}
                    icon="Copy"
                    compact={layout.compact}
                    colors={colors}
                    onPress={() => void handleCopySource()}
                  />
                  {canCopySvg ? (
                    <ToolbarButton
                      label={t('copySvg')}
                      icon="FileCode2"
                      compact={layout.compact}
                      colors={colors}
                      onPress={() => void handleCopySvg()}
                    />
                  ) : null}
                </View>
                <View style={{ flex: 1, minHeight: 0 }}>
                  <VisualFrame
                    hostId={host.id}
                    format={format}
                    title={title}
                    content={content}
                    renderedHtml={renderedHtml}
                    frameTheme={frameTheme}
                    scale={modalScale}
                    expanded
                  />
                </View>
              </View>
            </Modal.Content>
          </Modal>
        ) : null}
      </View>
    );
  };
