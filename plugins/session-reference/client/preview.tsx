import type { RpcOutput } from '@getpaseo/plugin';
import type { PluginHostProps } from '@getpaseo/plugin/client';
import { Text, View } from 'react-native';
import type { PreviewExcerpt, previewSession } from '../shared/contracts';
import type { useCopy } from './messages';
import { timeLabel } from './presentation';
import { SmallButton } from './controls';
import { searchWords } from '../shared/search';

type Theme = PluginHostProps['theme'];
type CopyFn = ReturnType<typeof useCopy>;

export function roleLabel(type: string, t: CopyFn): string {
  switch (type) {
    case 'user_message':
      return t('roleUser');
    case 'assistant_message':
      return t('roleAssistant');
    case 'provider_switch':
      return t('roleSwitch');
    case 'error':
      return t('roleError');
    case 'todo':
      return t('roleTodo');
    default:
      return type;
  }
}

export function Highlight({ value, query, theme }: { value: string; query: string; theme: Theme }) {
  const terms = [...new Set(searchWords(query))].sort((a, b) => b.length - a.length);
  if (!terms.length) return <>{value}</>;
  const escaped = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const parts = value.split(new RegExp('(' + escaped.join('|') + ')', 'gi'));
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 0 ? (
          part
        ) : (
          <Text
            key={index}
            style={{
              color: theme.colors.foreground,
              fontWeight: '700',
              backgroundColor: theme.colors.surface2,
              textDecorationLine: 'underline',
            }}
          >
            {part}
          </Text>
        ),
      )}
    </>
  );
}

function ExcerptRow({
  caption,
  split,
  excerpt,
  theme,
  locale,
  query,
}: {
  caption: string;
  split: boolean;
  excerpt: PreviewExcerpt;
  theme: Theme;
  locale: string;
  query: string;
}) {
  const { colors } = theme;
  const sm = theme.fontSize?.sm ?? 12;
  return (
    <View style={{ gap: 5 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: sm, fontWeight: '500' }}>
          {caption}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>
          {timeLabel(excerpt.timestamp, locale)}
        </Text>
      </View>
      <Text
        selectable
        numberOfLines={split || query ? undefined : 6}
        style={{
          color: colors.foreground,
          fontSize: theme.fontSize?.base ?? 14,
          lineHeight: (theme.fontSize?.base ?? 14) + 7,
        }}
      >
        {query ? <Highlight value={excerpt.text} query={query} theme={theme} /> : excerpt.text}
        {excerpt.truncated ? '…' : ''}
      </Text>
    </View>
  );
}

export function PreviewBox({
  split,
  query,
  match,
  theme,
  isRunning,
  details,
  originalTitle,
  retry,
  loading,
  error,
  data,
  locale,
  t,
}: {
  theme: Theme;
  split: boolean;
  query: string;
  match?: PreviewExcerpt;
  isRunning: boolean;
  details: string;
  originalTitle?: string;
  retry(): void;
  loading: boolean;
  error: boolean;
  data?: RpcOutput<typeof previewSession>;
  locale: string;
  t: CopyFn;
}) {
  const { colors } = theme;
  const prompts = data?.prompts ?? [];
  const initial = data?.initial;
  const showInitial = initial && !prompts.some((p) => p.seq === initial.seq);
  const row = (excerpt: PreviewExcerpt, caption: string) => (
    <ExcerptRow
      key={excerpt.seq}
      theme={theme}
      split={split}
      caption={caption}
      excerpt={excerpt}
      query={query}
      locale={locale}
    />
  );
  const heading = (label: string) => (
    <Text
      accessibilityRole="header"
      style={{ fontSize: theme.fontSize?.base ?? 14, fontWeight: '600', color: colors.foreground }}
    >
      {label}
    </Text>
  );
  const inPreview =
    match &&
    [...prompts, ...(data?.recent ?? []), initial].some(
      (excerpt) =>
        excerpt &&
        excerpt.seq === match.seq &&
        query
          .toLowerCase()
          .split(/\s+/)
          .every((word) => excerpt.text.toLowerCase().includes(word)),
    );
  return (
    <View
      style={{
        borderTopWidth: split ? 0 : 1,
        borderTopColor: colors.border,
        backgroundColor: split ? colors.surface0 : colors.surface1,
        paddingHorizontal: split ? 18 : 14,
        paddingVertical: split ? 16 : 12,
        gap: 14,
      }}
    >
      <Text
        selectable
        numberOfLines={split ? undefined : 1}
        ellipsizeMode="middle"
        style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}
      >
        {details}
      </Text>
      {originalTitle &&
        ![initial, ...prompts].some((entry) => entry?.text.startsWith(originalTitle)) && (
          <Text
            numberOfLines={3}
            style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}
          >
            {t('originalTitle')} · <Highlight value={originalTitle} query={query} theme={theme} />
          </Text>
        )}
      {isRunning && (
        <Text style={{ color: colors.statusWarning, fontSize: theme.fontSize?.sm ?? 12 }}>
          {t('runningCutoffHint')}
        </Text>
      )}
      {match && !inPreview && (
        <View style={{ gap: 8 }}>
          {heading(t('messageHit'))}
          {row(match, roleLabel(match.type, t))}
        </View>
      )}
      {loading ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          {t('previewLoading')}
        </Text>
      ) : error || !data || data.error === 'history-unavailable' ? (
        <View style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
          <Text style={{ flex: 1, color: colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12 }}>
            {t('previewFailed')}
          </Text>
          <SmallButton theme={theme} label={t('retry')} onPress={retry} />
        </View>
      ) : data.error === 'empty-history' ||
        (!prompts.length && !data.initial && data.recent.length === 0) ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          {t('previewEmpty')}
        </Text>
      ) : (
        <>
          {prompts.length > 0 && (
            <View style={{ gap: 10 }}>
              {heading(t('recentPrompts'))}
              {prompts.map((prompt) => (
                <View
                  key={prompt.seq}
                  style={{
                    backgroundColor: split ? colors.surface1 : colors.surface0,
                    borderRadius: 10,
                    padding: 12,
                  }}
                >
                  {row(
                    prompt,
                    prompt.seq === initial?.seq ? t('initialRequestLabel') : t('roleUser'),
                  )}
                </View>
              ))}
            </View>
          )}
          {showInitial && row(initial, t('initialRequestLabel'))}
          {data.recent.length > 0 && (
            <View style={{ gap: 10 }}>
              {heading(t('recentUpdates'))}
              {data.recent.map((excerpt) => row(excerpt, roleLabel(excerpt.type, t)))}
            </View>
          )}
          {data.hasMoreHistory && (
            <Text style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
              {t('moreHistoryHint')}
            </Text>
          )}
        </>
      )}
    </View>
  );
}
