import {
  useComposers,
  useRpc,
  useTranslation,
  type PluginComposer,
  type PluginScreenProps,
  type PluginHostProps,
} from '@getpaseo/plugin/client';
import { FlatList, Icon, ProviderIcon, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View, type FlatList as NativeList } from 'react-native';
import {
  listSessions,
  prepareSession,
  previewSession,
  type PreviewExcerpt,
  type SessionSummary,
  type WorkspaceContext,
} from '../shared/contracts';
import { messages, useCopy } from './messages';
import {
  directoryName,
  attachedReferences,
  SOURCE_ID,
  presentSession,
  timeLabel,
  toAttachmentItem,
} from './presentation';

const NOOP_TOAST = { show() {}, error() {} };
const useSafeToast = typeof useToast === 'function' ? useToast : () => NOOP_TOAST;
const EMPTY_COMPOSERS: readonly PluginComposer[] = [];
const useSafeComposers = typeof useComposers === 'function' ? useComposers : () => EMPTY_COMPOSERS;
const hasProviderIcon = typeof ProviderIcon === 'function';

function useDebounced(value: string, delayMs = 200): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === '') {
      setSettled('');
      return;
    }
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

function paramString(
  params: PluginScreenProps['params'] | undefined,
  key: string,
): string | undefined {
  const val = params?.[key];
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

export function SessionReferenceBrowser({
  theme,
  layout,
  host,
  params,
  navigation,
}: PluginScreenProps) {
  const targetAgentId = paramString(params, 'targetAgentId');
  const composers = useSafeComposers(
    targetAgentId ? { agentId: targetAgentId } : { focused: true },
  );
  return (
    <SessionList
      theme={theme}
      layout={layout}
      host={host}
      navigation={navigation}
      initialQuery={paramString(params, 'query')}
      targetComposer={composers[0] ?? null}
      context={{
        workspaceId: paramString(params, 'workspaceId'),
        cwd: paramString(params, 'cwd'),
        excludeAgentId: targetAgentId,
      }}
    />
  );
}

interface SessionListProps extends PluginHostProps {
  navigation?: PluginScreenProps['navigation'];
  initialQuery?: string;
  context: WorkspaceContext;
  targetComposer: PluginComposer | null;
  close?: () => void;
}

export function SessionList({
  theme,
  layout,
  host,
  context,
  targetComposer,
  navigation,
  initialQuery = '',
  close,
}: SessionListProps) {
  const { colors } = theme;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const compact = layout.compact;
  const { t, locale } = useTranslation(messages);
  const toast = useSafeToast();
  const { workspaceId, cwd: workspaceCwd, excludeAgentId: targetAgentId } = context;
  const hasWorkspaceScope = Boolean(workspaceId || workspaceCwd);

  const [query, setQuery] = useState(initialQuery);
  const settledQuery = useDebounced(query.trim().slice(0, 300));
  const [scope, setScope] = useState<'workspace' | 'all'>('all');
  const [includeArchived, setIncludeArchived] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const listRef = useRef<NativeList<SessionSummary>>(null);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);
  useEffect(() => {
    setExpandedId(null);
    setHighlight(-1);
  }, [host.id, settledQuery, workspaceId, workspaceCwd, scope, includeArchived]);

  const attachedByAgentId = useMemo(
    () => attachedReferences(targetComposer?.attachments),
    [targetComposer?.attachments],
  );

  const listRpc = useRpc(listSessions);
  const prepareRpc = useRpc(prepareSession);
  const previewRpc = useRpc(previewSession);

  const effectiveScope = hasWorkspaceScope ? scope : 'all';
  const sessionsQuery = useQuery({
    queryKey: [
      'session-reference-browser',
      host.id,
      settledQuery,
      effectiveScope,
      workspaceId ?? '',
      workspaceCwd ?? '',
      includeArchived,
      targetAgentId ?? '',
    ],
    queryFn: () =>
      listRpc({
        query: settledQuery,
        workspaceId,
        cwd: workspaceCwd,
        scope: effectiveScope,
        includeArchived,
        excludeAgentId: targetAgentId,
        limit: 40,
      }),
    retry: false,
    staleTime: 10_000,
  });

  const previewQuery = useQuery({
    queryKey: ['session-reference-preview', host.id, expandedId ?? ''],
    queryFn: () => previewRpc({ agentId: expandedId! }),
    enabled: expandedId !== null,
    retry: false,
    staleTime: 15_000,
  });

  const handleToggleAttach = useCallback(
    async (summary: SessionSummary) => {
      if (!targetComposer) return;
      const existingItemId = attachedByAgentId.get(summary.agentId);
      if (existingItemId) {
        targetComposer.removeAttachment({ sourceId: SOURCE_ID, itemId: existingItemId });
        toast.show(t('removedToast'));
        return;
      }
      setPendingId(summary.agentId);
      try {
        const prepared = await prepareRpc({ agentId: summary.agentId });
        if (prepared.error === 'empty-history') {
          toast.error(t('emptyHistoryError'));
          return;
        }
        if (prepared.error || !prepared.item) {
          toast.error(t('historyUnavailable'));
          return;
        }
        const presented = toAttachmentItem(presentSession(prepared.item, locale));
        targetComposer.addAttachment({ sourceId: SOURCE_ID, item: presented });
        toast.show(t('attachedToast'), { variant: 'success' });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('historyUnavailable'));
      } finally {
        setPendingId((current) => (current === summary.agentId ? null : current));
      }
    },
    [attachedByAgentId, locale, prepareRpc, t, targetComposer, toast],
  );

  const handleReturnToComposer = useCallback(() => {
    close?.();
    if (!targetComposer || typeof targetComposer.focus !== 'function') return;
    void Promise.resolve(targetComposer.focus()).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : t('historyUnavailable'));
    });
  }, [close, targetComposer, t, toast]);

  const items = sessionsQuery.data?.items ?? [];
  const attachedCount = attachedByAgentId.size;
  const pad = compact ? 12 : 18;
  const counts = { workspace: 0, directory: 0, other: 0 };
  for (const item of items) counts[item.workspaceMatch ?? 'other']++;
  const updating = query.trim().slice(0, 300) !== settledQuery;

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View
        style={{
          paddingHorizontal: pad,
          paddingTop: 12,
          paddingBottom: 8,
          gap: 8,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingHorizontal: 12,
            minHeight: compact ? 42 : 38,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: searchFocused ? colors.accent : colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Icon name="Search" size={16} color={colors.foregroundMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => {
              setSearchFocused(false);
              setHighlight(-1);
            }}
            onKeyPress={(event) => {
              const { key } = event.nativeEvent;
              if (
                layout.platform !== 'web' ||
                ('isComposing' in event.nativeEvent && event.nativeEvent.isComposing) ||
                updating ||
                !items.length ||
                (key !== 'ArrowDown' && key !== 'ArrowUp')
              )
                return;
              event.preventDefault();
              const next =
                key === 'ArrowDown'
                  ? Math.min(highlight + 1, items.length - 1)
                  : Math.max(0, highlight - 1);
              setHighlight(next);
              listRef.current?.scrollToIndex({ index: next, viewPosition: 0.5 });
            }}
            onSubmitEditing={() => {
              const selected = items[highlight];
              if (!selected || updating || pendingId !== null) return;
              if (targetComposer) void handleToggleAttach(selected);
              else setExpandedId(selected.agentId);
            }}
            blurOnSubmit={layout.platform !== 'web'}
            submitBehavior={layout.platform === 'web' ? 'submit' : 'blurAndSubmit'}
            autoFocus={!compact}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={300}
            returnKeyType="search"
            placeholder={compact ? t('search') : t('searchPlaceholder')}
            placeholderTextColor={colors.foregroundMuted}
            accessibilityLabel={t('search')}
            style={{
              flex: 1,
              minWidth: 0,
              color: colors.foreground,
              fontSize: base,
              paddingVertical: 8,
              outlineWidth: 0,
              outlineStyle: 'solid',
            }}
          />
          {query.length > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('clearSearch')}
              onPress={() => setQuery('')}
              hitSlop={8}
              style={{ padding: 3 }}
            >
              <Icon name="X" size={15} color={colors.foregroundMuted} />
            </Pressable>
          )}
        </View>
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            flexWrap: 'wrap',
            columnGap: 16,
            rowGap: 4,
          }}
        >
          {hasWorkspaceScope && (
            <Filter
              label={t('scopeOnly')}
              checked={scope === 'workspace'}
              theme={theme}
              compact={compact}
              onPress={() => setScope(scope === 'workspace' ? 'all' : 'workspace')}
            />
          )}
          <Filter
            label={t('includeArchived')}
            checked={includeArchived}
            theme={theme}
            compact={compact}
            onPress={() => setIncludeArchived((value) => !value)}
          />
        </View>
        {!targetComposer && (
          <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>{t('noTargetHint')}</Text>
        )}
      </View>

      {sessionsQuery.isPending || sessionsQuery.isError || items.length === 0 ? (
        <View
          style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 20 }}
        >
          <Icon
            name={sessionsQuery.isError ? 'CircleAlert' : 'MessagesSquare'}
            size={24}
            color={colors.foregroundMuted}
          />
          <Text
            accessibilityRole={sessionsQuery.isError ? 'alert' : undefined}
            style={{
              color: sessionsQuery.isError ? colors.statusDanger : colors.foregroundMuted,
              textAlign: 'center',
              fontSize: base,
            }}
          >
            {sessionsQuery.isPending
              ? t('loadingConversations')
              : sessionsQuery.isError
                ? t('historyUnavailable')
                : t('noConversations')}
          </Text>
          {sessionsQuery.isError ? (
            <SmallButton
              label={t('retry')}
              compact={compact}
              theme={theme}
              onPress={() => void sessionsQuery.refetch()}
            />
          ) : !sessionsQuery.isPending && (scope === 'workspace' || !includeArchived || query) ? (
            <SmallButton
              label={scope === 'workspace' ? t('showAllWorkspaces') : t('resetFilters')}
              compact={compact}
              theme={theme}
              onPress={() => {
                if (scope === 'workspace') setScope('all');
                else {
                  setQuery('');
                  setIncludeArchived(true);
                }
              }}
            />
          ) : null}
        </View>
      ) : (
        <FlatList
          ref={listRef}
          onScrollToIndexFailed={({ index, averageItemLength }) =>
            listRef.current?.scrollToOffset({ offset: averageItemLength * index })
          }
          style={{ flex: 1, minHeight: 0, opacity: updating ? 0.65 : 1 }}
          contentContainerStyle={{ paddingHorizontal: pad, paddingBottom: 20 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          data={items}
          keyExtractor={(item) => item.agentId}
          renderItem={({ item, index }) => {
            const isAttached = attachedByAgentId.has(item.agentId);
            const isExpanded = expandedId === item.agentId;
            const isPending = pendingId === item.agentId;
            const place = item.workspaceName?.trim() || directoryName(item.cwd);
            const relTime = timeLabel(item.updatedAt || item.lastUserMessageAt || '', locale);
            const group = item.workspaceMatch ?? 'other';
            const local = group !== 'other';
            const heading =
              group === 'workspace'
                ? t('scopeWorkspace')
                : group === 'directory'
                  ? t('sameDirectory')
                  : hasWorkspaceScope
                    ? t('otherWorkspaces')
                    : t('scopeAll');
            const startGroup =
              index === 0 || group !== (items[index - 1]?.workspaceMatch ?? 'other');
            const title = item.title || t('untitled');
            const metadata = [
              !local && place,
              compact && relTime,
              !compact && (item.model || item.provider),
              !compact && item.identifier,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <View>
                {startGroup && (
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 7,
                      paddingTop: index === 0 ? 12 : 18,
                      paddingBottom: 5,
                    }}
                  >
                    <Icon
                      name={local ? 'FolderOpen' : 'Folders'}
                      size={14}
                      color={colors.foregroundMuted}
                    />
                    <Text
                      accessibilityRole="header"
                      numberOfLines={1}
                      style={{
                        fontSize: sm,
                        fontWeight: '600',
                        color: colors.foreground,
                        flexShrink: 1,
                      }}
                    >
                      {heading}
                      {local
                        ? ' · ' +
                          (group === 'directory' ? directoryName(workspaceCwd || item.cwd) : place)
                        : ''}
                    </Text>
                    <Text style={{ fontSize: sm, color: colors.foregroundMuted }}>
                      ({counts[group]})
                    </Text>
                  </View>
                )}
                <View
                  style={{
                    borderBottomWidth: 1,
                    borderBottomColor: colors.border,
                    backgroundColor:
                      highlight === index
                        ? colors.surface2
                        : isExpanded || isAttached
                          ? colors.surface1
                          : colors.surface0,
                  }}
                >
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: compact ? 6 : 12,
                      paddingRight: 4,
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        (isExpanded ? t('hidePreview') : t('preview')) + ' ' + title
                      }
                      accessibilityState={{ expanded: isExpanded }}
                      onPress={() => setExpandedId(isExpanded ? null : item.agentId)}
                      style={(state) => ({
                        flex: 1,
                        minWidth: 0,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: compact ? 7 : 10,
                        paddingVertical: 11,
                        paddingHorizontal: 3,
                        backgroundColor:
                          state.pressed || ('hovered' in state && state.hovered)
                            ? colors.surface2
                            : 'transparent',
                      })}
                    >
                      <Icon
                        name={isExpanded ? 'ChevronDown' : 'ChevronRight'}
                        size={14}
                        color={colors.foregroundMuted}
                      />
                      {hasProviderIcon ? (
                        <ProviderIcon provider={item.provider} hostId={host.id} size={17} />
                      ) : (
                        <Icon name="MessagesSquare" size={16} color={colors.foregroundMuted} />
                      )}
                      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                        <Text
                          numberOfLines={isExpanded ? undefined : compact ? 2 : 1}
                          style={{
                            color: colors.foreground,
                            fontSize: base,
                            lineHeight: base + 5,
                            fontWeight: '500',
                          }}
                        >
                          {title}
                        </Text>
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          {!!metadata && (
                            <Text
                              numberOfLines={1}
                              style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: sm }}
                            >
                              {metadata}
                            </Text>
                          )}
                          {item.status === 'running' && (
                            <Badge
                              label={t('runningBadge')}
                              tone={colors.statusWarning}
                              theme={theme}
                            />
                          )}
                          {item.archived && (
                            <Badge
                              label={t('archivedBadge')}
                              tone={colors.foregroundMuted}
                              theme={theme}
                            />
                          )}
                        </View>
                      </View>
                      {!compact && !!relTime && (
                        <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>
                          {relTime}
                        </Text>
                      )}
                    </Pressable>
                    {targetComposer ? (
                      <SmallButton
                        label={isPending ? t('attaching') : isAttached ? t('remove') : t('attach')}
                        icon={isAttached ? 'Check' : 'Plus'}
                        selected={isAttached}
                        disabled={pendingId !== null || updating}
                        compact={compact}
                        theme={theme}
                        onPress={() => void handleToggleAttach(item)}
                      />
                    ) : navigation?.openAgent ? (
                      <SmallButton
                        label={t('openConversation')}
                        icon="ExternalLink"
                        compact={compact}
                        theme={theme}
                        onPress={() =>
                          navigation.openAgent({
                            agentId: item.agentId,
                            ...(navigation.supportsFocusHost ? { focusHost: true } : {}),
                          })
                        }
                      />
                    ) : null}
                  </View>
                  {isExpanded && (
                    <PreviewBox
                      theme={theme}
                      isRunning={item.status === 'running'}
                      loading={previewQuery.isFetching}
                      error={previewQuery.isError}
                      data={previewQuery.data}
                      details={[item.model || item.provider, item.identifier]
                        .filter(Boolean)
                        .join(' · ')}
                      retry={() => void previewQuery.refetch()}
                      locale={locale}
                      t={t}
                    />
                  )}
                </View>
              </View>
            );
          }}
        />
      )}
      {targetComposer && attachedCount > 0 && (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            paddingHorizontal: pad,
            paddingVertical: 10,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Icon name="Paperclip" size={15} color={colors.foregroundMuted} />
          <Text
            numberOfLines={1}
            style={{ flex: 1, color: colors.foreground, fontSize: base, fontWeight: '500' }}
          >
            {t('attachedSummary', { count: attachedCount })}
          </Text>
          <SmallButton
            label={close ? t('done') : t('returnToChat')}
            icon="ArrowRight"
            primary
            disabled={pendingId !== null}
            compact={compact}
            theme={theme}
            onPress={handleReturnToComposer}
          />
        </View>
      )}
    </View>
  );
}

type Theme = PluginHostProps['theme'];

function Filter({
  label,
  checked,
  theme,
  compact,
  onPress,
}: {
  label: string;
  checked: boolean;
  theme: Theme;
  compact: boolean;
  onPress(): void;
}) {
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked }}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: compact ? 36 : 28,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      {checked ? (
        <View
          style={{
            width: 15,
            height: 15,
            borderRadius: 4,
            backgroundColor: colors.accent,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Icon name="Check" size={13} color={colors.accentForeground} />
        </View>
      ) : (
        <Icon name="Square" size={15} color={colors.foregroundMuted} />
      )}
      <Text
        style={{
          fontSize: theme.fontSize?.sm ?? 12,
          color: checked ? colors.foreground : colors.foregroundMuted,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function Badge({ label, tone, theme }: { label: string; tone: string; theme: Theme }) {
  return (
    <View
      style={{
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Text style={{ color: tone, fontSize: theme.fontSize?.sm ?? 12 }}>{label}</Text>
    </View>
  );
}

function SmallButton({
  label,
  icon,
  primary,
  selected,
  disabled,
  compact = false,
  theme,
  onPress,
}: {
  label: string;
  icon?: string;
  primary?: boolean;
  selected?: boolean;
  disabled?: boolean;
  compact?: boolean;
  theme: Theme;
  onPress(): void;
}) {
  const { colors } = theme;
  const fg = primary ? colors.accentForeground : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={(state) => ({
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        minHeight: compact ? 38 : 30,
        paddingHorizontal: compact ? 9 : 10,
        paddingVertical: compact ? 8 : 7,
        borderRadius: 6,
        borderWidth: primary ? 0 : 1,
        borderColor: selected ? colors.accent : colors.border,
        backgroundColor: primary
          ? colors.accent
          : selected || state.pressed || ('hovered' in state && state.hovered)
            ? colors.surface2
            : colors.surface0,
        opacity: disabled ? 0.55 : state.pressed ? 0.85 : 1,
        flexShrink: 0,
      })}
    >
      {icon && <Icon name={icon} size={13} color={fg} />}
      <Text
        numberOfLines={1}
        style={{ flexShrink: 1, color: fg, fontSize: theme.fontSize?.sm ?? 12, fontWeight: '600' }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

type CopyFn = ReturnType<typeof useCopy>;

function roleLabel(type: string, t: CopyFn): string {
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

function ExcerptRow({
  excerpt,
  theme,
  locale,
  t,
}: {
  excerpt: PreviewExcerpt;
  theme: Theme;
  locale: string;
  t: CopyFn;
}) {
  const { colors } = theme;
  return (
    <View style={{ gap: 3 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text
          style={{
            color: colors.foregroundMuted,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: '600',
          }}
        >
          {roleLabel(excerpt.type, t)}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          {timeLabel(excerpt.timestamp, locale)}
        </Text>
      </View>
      <Text
        numberOfLines={3}
        style={{
          color: colors.foreground,
          fontSize: theme.fontSize?.base ?? 14,
          lineHeight: (theme.fontSize?.base ?? 14) + 6,
        }}
      >
        {excerpt.text}
        {excerpt.truncated ? '…' : ''}
      </Text>
    </View>
  );
}

function PreviewBox({
  theme,
  isRunning,
  details,
  retry,
  loading,
  error,
  data,
  locale,
  t,
}: {
  theme: Theme;
  isRunning: boolean;
  details: string;
  retry(): void;
  loading: boolean;
  error: boolean;
  data:
    | {
        initial: PreviewExcerpt | null;
        recent: PreviewExcerpt[];
        hasMoreHistory: boolean;
        error?: 'empty-history' | 'history-unavailable';
      }
    | undefined;
  locale: string;
  t: CopyFn;
}) {
  const { colors } = theme;
  return (
    <View
      style={{
        borderTopWidth: 1,
        borderTopColor: colors.border,
        backgroundColor: colors.surface1,
        paddingHorizontal: 14,
        paddingVertical: 10,
        gap: 8,
      }}
    >
      <Text
        numberOfLines={1}
        style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}
      >
        {details}
      </Text>
      {isRunning && (
        <Text style={{ color: colors.statusWarning, fontSize: theme.fontSize?.sm ?? 12 }}>
          {t('runningCutoffHint')}
        </Text>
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
      ) : data.error === 'empty-history' || (!data.initial && data.recent.length === 0) ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          {t('previewEmpty')}
        </Text>
      ) : (
        <>
          {data.initial && (
            <View style={{ gap: 4 }}>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: theme.fontSize?.sm ?? 12,
                  fontWeight: '600',
                }}
              >
                {t('initialRequestLabel')}
              </Text>
              <ExcerptRow excerpt={data.initial} theme={theme} locale={locale} t={t} />
            </View>
          )}
          {data.recent.length > 0 && (
            <View style={{ gap: 6 }}>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: theme.fontSize?.sm ?? 12,
                  fontWeight: '600',
                }}
              >
                {t('latestMessagesLabel')}
              </Text>
              {data.recent.map((excerpt) => (
                <ExcerptRow
                  key={excerpt.seq}
                  excerpt={excerpt}
                  theme={theme}
                  locale={locale}
                  t={t}
                />
              ))}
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
