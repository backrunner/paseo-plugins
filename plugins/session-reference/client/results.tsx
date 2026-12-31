import type { PluginHostProps } from '@getpaseo/plugin/client';
import { Icon } from '@getpaseo/plugin/client/ui';
import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { SessionSummary } from '../shared/contracts';
import { AGENT_RANK, matchRank, MESSAGE_RANK, searchWords, TITLE_RANK } from '../shared/search';
import { Badge, SessionIcon } from './controls';
import { useCopy } from './messages';
import { compactTitle, directoryName, timeLabel } from './presentation';
import { Highlight, roleLabel } from './preview';

export function resultsFor(
  pages: { items: SessionSummary[] }[] | undefined,
  hits: SessionSummary[] | undefined,
  query: string,
) {
  const unique = new Map<string, SessionSummary>();
  for (const page of pages ?? []) {
    for (const item of page.items) if (!unique.has(item.agentId)) unique.set(item.agentId, item);
  }
  for (const hit of hits ?? []) {
    const existing = unique.get(hit.agentId);
    unique.set(hit.agentId, existing ? { ...existing, match: hit.match } : hit);
  }
  const words = searchWords(query);
  const counts = new Map<string, number>();
  const ranked = [...unique.values()].map((item) => {
    counts.set(item.title, (counts.get(item.title) ?? 0) + 1);
    const rank = words.length ? matchRank(item, words) : 0;
    const group = !words.length
      ? 'recent'
      : rank <= TITLE_RANK
        ? 'matchingTitles'
        : rank < MESSAGE_RANK
          ? 'matchingDetails'
          : 'matchingMessages';
    return { item, rank, group } as const;
  });
  if (words.length)
    ranked.sort((a, b) => a.rank - b.rank || b.item.updatedAt.localeCompare(a.item.updatedAt));
  return { ranked, counts };
}

export function ResultRow({
  item,
  theme,
  compact,
  hostId,
  locale,
  query,
  rank,
  duplicate,
  active,
  highlighted,
  selected,
  disabled,
  onPreview,
  action,
  inline,
}: {
  item: SessionSummary;
  theme: PluginHostProps['theme'];
  compact: boolean;
  hostId: string;
  locale: string;
  query: string;
  rank: number;
  duplicate: boolean;
  active: boolean;
  highlighted: boolean;
  selected: boolean;
  disabled: boolean;
  onPreview(): void;
  action: ReactNode;
  inline?: ReactNode;
}) {
  const t = useCopy();
  const { colors } = theme;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const title = item.title || t('untitled');
  const project = item.projectName || directoryName(item.cwd);
  const time = timeLabel(item.updatedAt || item.lastUserMessageAt || '', locale);
  const terms = searchWords(query);
  const contains = (value?: string | null) =>
    value && terms.some((word) => value.toLowerCase().includes(word));
  const original =
    item.agentTitle &&
    (duplicate || rank === AGENT_RANK || (rank > TITLE_RANK && contains(item.agentTitle)));
  const detail =
    contains(item.agentId) || contains(item.identifier) || duplicate
      ? item.identifier
      : contains(item.model)
        ? item.model
        : contains(item.provider)
          ? item.provider
          : !contains(project) && contains(item.cwd)
            ? compactTitle(item.cwd, 30, query)
            : undefined;
  const message = rank === MESSAGE_RANK && item.match;
  const muted = { color: colors.foregroundMuted, fontSize: sm };
  return (
    <View
      style={{
        borderRadius: 9,
        marginVertical: 1,
        overflow: 'hidden',
        backgroundColor: highlighted
          ? colors.surface2
          : active || selected
            ? colors.surface1
            : colors.surface0,
      }}
    >
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          paddingRight: compact ? 0 : 6,
          gap: compact ? 2 : 8,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={(active ? t('hidePreview') : t('preview')) + ' ' + title}
          accessibilityHint={[project, item.archived && t('archivedBadge'), time, item.identifier]
            .filter(Boolean)
            .join(' · ')}
          accessibilityState={{ expanded: active }}
          disabled={disabled}
          onPress={onPreview}
          style={(state) => ({
            flex: 1,
            minWidth: 0,
            flexDirection: 'row',
            alignItems: 'center',
            gap: compact ? 4 : 10,
            paddingVertical: compact ? 12 : 10,
            paddingHorizontal: compact ? 6 : 9,
            borderRadius: 8,
            backgroundColor:
              state.pressed || ('hovered' in state && state.hovered)
                ? colors.surface2
                : 'transparent',
          })}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
            <Text
              numberOfLines={inline ? undefined : 2}
              style={{
                color: colors.foreground,
                fontSize: compact ? base + 1 : base,
                lineHeight: base + 6,
                fontWeight: '600',
              }}
            >
              <Highlight
                value={query && !active ? compactTitle(title, compact ? 58 : 88, query) : title}
                query={query}
                theme={theme}
              />
            </Text>
            {original && (
              <Text numberOfLines={1} style={{ ...muted, lineHeight: sm + 5 }}>
                <Highlight
                  value={compactTitle(item.agentTitle!, compact ? 36 : 60, query)}
                  query={query}
                  theme={theme}
                />
              </Text>
            )}
            {!!message && (
              <Text numberOfLines={2} style={{ ...muted, fontSize: base, lineHeight: base + 6 }}>
                {roleLabel(message.type, t)} ·{' '}
                <Highlight
                  value={compactTitle(
                    message.text + (message.truncated ? '…' : ''),
                    compact ? 56 : 90,
                    query,
                  )}
                  query={query}
                  theme={theme}
                />
              </Text>
            )}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <SessionIcon hostId={hostId} provider={item.provider} theme={theme} size={14} />
              <Text numberOfLines={1} style={{ ...muted, flexShrink: 1, minWidth: 0 }}>
                <Highlight value={project} query={query} theme={theme} />
              </Text>
              {!!detail && (
                <Text numberOfLines={1} style={{ ...muted, flexShrink: 1 }}>
                  <Highlight value={detail} query={query} theme={theme} />
                </Text>
              )}
              {item.status === 'running' && (
                <Badge label={t('runningBadge')} tone={colors.statusWarning} theme={theme} />
              )}
              {item.archived && <Icon name="Archive" size={13} color={colors.foregroundMuted} />}
              {!!time && (
                <Text numberOfLines={1} style={{ ...muted, marginLeft: 'auto' }}>
                  {time}
                </Text>
              )}
            </View>
          </View>
          <Icon
            name={inline ? 'ChevronDown' : 'ChevronRight'}
            size={14}
            color={colors.foregroundMuted}
          />
        </Pressable>
        {action}
      </View>
      {inline}
    </View>
  );
}
