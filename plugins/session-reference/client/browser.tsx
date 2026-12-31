import {
  useComposers,
  useRpc,
  useTranslation,
  type PluginComposer,
  type PluginScreenProps,
  type PluginHostProps,
} from '@getpaseo/plugin/client';
import { FlatList, ScrollView, Icon, TextInput, useToast } from '@getpaseo/plugin/client/ui';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  Text,
  View,
  type TextInput as NativeInput,
  type FlatList as NativeList,
} from 'react-native';
import {
  listSessions,
  prepareSession,
  previewSession,
  type SessionSummary,
  type WorkspaceContext,
} from '../shared/contracts';
import { canStreamMessages, useMessageSearch } from './message-search';
import { Filter, SelectionBar, SmallButton } from './controls';
import { PreviewBox } from './preview';
import { ScopeBar, ProjectPicker, type Scope } from './projects';
import { ResultRow, resultsFor } from './results';
import { messages } from './messages';
import { attachedReferences, SOURCE_ID, composerAttachment } from './presentation';

const NOOP_TOAST = { show() {}, error() {} };
const useSafeToast = typeof useToast === 'function' ? useToast : () => NOOP_TOAST;
const EMPTY_COMPOSERS: readonly PluginComposer[] = [];
const useSafeComposers = typeof useComposers === 'function' ? useComposers : () => EMPTY_COMPOSERS;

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
      key={JSON.stringify([host.id, params])}
      theme={theme}
      layout={layout}
      host={host}
      navigation={navigation}
      initialQuery={paramString(params, 'query')}
      targetComposer={composers[0] ?? null}
      context={{
        workspaceId: paramString(params, 'workspaceId'),
        projectId: paramString(params, 'projectId'),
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
  const [width, setWidth] = useState(0);
  const [short, setShort] = useState(false);
  const compact = layout.compact || (width > 0 && width < 480);
  const split = !compact && width >= 820;
  const { t, locale } = useTranslation(messages);
  const toast = useSafeToast();
  const { workspaceId, projectId, cwd: workspaceCwd, excludeAgentId: targetAgentId } = context;
  const hasWorkspaceScope = Boolean(workspaceId || workspaceCwd);
  const hasContext = hasWorkspaceScope || !!projectId;

  const [query, setQuery] = useState(initialQuery);
  const settledQuery = useDebounced(query.trim().slice(0, 300));
  const [scope, setScope] = useState<Scope>(hasContext && !initialQuery ? 'project' : 'all');
  const [choosing, setChoosing] = useState(false);
  const [titlesOnly, setTitlesOnly] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const searchRef = useRef<NativeInput>(null);
  const listRef = useRef<NativeList<SessionSummary>>(null);

  useEffect(() => {
    if (!choosing && !compact) searchRef.current?.focus();
  }, [choosing, compact]);
  useEffect(() => {
    setExpandedId(null);
    setHighlightId(null);
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [
    host.id,
    settledQuery,
    workspaceId,
    projectId,
    workspaceCwd,
    scope,
    includeArchived,
    targetAgentId,
    titlesOnly,
  ]);

  const attachedByAgentId = useMemo(
    () => attachedReferences(targetComposer?.attachments),
    [targetComposer?.attachments],
  );

  const listRpc = useRpc(listSessions);
  const prepareRpc = useRpc(prepareSession);
  const previewRpc = useRpc(previewSession);

  const filters = {
    ...context,
    scope: typeof scope === 'object' ? ('project' as const) : scope,
    ...(typeof scope === 'object' ? { selectedProject: scope.key } : {}),
    includeArchived,
  };
  const updating = query.trim().slice(0, 300) !== settledQuery;
  const search = useMessageSearch(
    host.id,
    {
      ...filters,
      query: titlesOnly ? '' : settledQuery,
    },
    updating,
  );
  const sessionsQuery = useInfiniteQuery({
    queryKey: ['session-reference-browser', host.id, settledQuery, filters, titlesOnly],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      listRpc({
        ...filters,
        ...(pageParam ? { offset: pageParam } : {}),
        query: settledQuery,
        limit: 40,
        ...(titlesOnly
          ? { titlesOnly: true }
          : !canStreamMessages && settledQuery
            ? { recentMessages: true }
            : {}),
      }),
    getNextPageParam: (page) => page.nextOffset,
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

  const pending = useRef(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  const handleToggleAttach = useCallback(
    async (summary: SessionSummary) => {
      if (!targetComposer || pending.current) return;
      const existingItemId = attachedByAgentId.get(summary.agentId);
      if (existingItemId) {
        targetComposer.removeAttachment({ sourceId: SOURCE_ID, itemId: existingItemId });
        if (compact) setExpandedId(null);
        return;
      }
      pending.current = true;
      setPendingId(summary.agentId);
      try {
        const prepared = await prepareRpc({ agentId: summary.agentId });
        if (!active.current) return;
        if (prepared.error === 'empty-history') {
          toast.error(t('emptyHistoryError'));
          return;
        }
        if (prepared.error || !prepared.item) {
          toast.error(t('historyUnavailable'));
          return;
        }
        const presented = composerAttachment(prepared.item, locale);
        targetComposer.addAttachment({ sourceId: SOURCE_ID, item: presented });
        if (compact) setExpandedId((id) => (id === summary.agentId ? null : id));
      } catch (error) {
        if (active.current)
          toast.error(error instanceof Error ? error.message : t('historyUnavailable'));
      } finally {
        pending.current = false;
        setPendingId((current) => (current === summary.agentId ? null : current));
      }
    },
    [attachedByAgentId, compact, locale, prepareRpc, t, targetComposer, toast],
  );

  const handleReturnToComposer = useCallback(() => {
    close?.();
    if (!targetComposer || typeof targetComposer.focus !== 'function') return;
    void Promise.resolve(targetComposer.focus()).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : t('historyUnavailable'));
    });
  }, [close, targetComposer, t, toast]);

  const { ranked, counts } = useMemo(
    () => resultsFor(sessionsQuery.data?.pages, search.current?.items, settledQuery),
    [sessionsQuery.data, search.current?.items, settledQuery],
  );
  const items = ranked.map((row) => row.item);
  const highlight = items.findIndex((item) => item.agentId === highlightId);
  const expanded = items.find((item) => item.agentId === expandedId);
  const preview = expanded && (
    <PreviewBox
      theme={theme}
      isRunning={expanded.status === 'running'}
      loading={previewQuery.isFetching && !previewQuery.data}
      error={previewQuery.isError}
      data={previewQuery.data}
      split={split || compact}
      match={expanded.match}
      query={settledQuery}
      originalTitle={expanded.agentTitle}
      details={[
        expanded.projectName,
        expanded.model || expanded.provider,
        expanded.identifier,
        expanded.cwd,
      ]
        .filter(Boolean)
        .join(' · ')}
      retry={() => void previewQuery.refetch()}
      locale={locale}
      t={t}
    />
  );
  const attachedCount = attachedByAgentId.size;
  const pad = compact ? 12 : 16;
  const progress = search.current;
  const showStatus = search.enabled && (search.running || progress?.more || progress?.failed);
  const detail = compact && expanded;
  const pendingList = !items.length && (updating || sessionsQuery.isPending || search.running);
  function choose(next: Scope) {
    setScope(next);
    setChoosing(false);
    if (!choosing && !compact) searchRef.current?.focus();
  }
  const rowAction = (item: SessionSummary, inPreview = false) => {
    const isAttached = attachedByAgentId.has(item.agentId);
    const isPending = pendingId === item.agentId;
    const label = isPending ? t('attaching') : isAttached ? t('remove') : t('attach');
    const icon = isPending ? 'Clock' : isAttached ? 'Check' : 'Plus';
    if (targetComposer) {
      if (compact && !inPreview)
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityHint={item.title}
            accessibilityState={{ selected: isAttached, disabled: pendingId !== null || updating }}
            disabled={pendingId !== null || updating}
            onPress={() => void handleToggleAttach(item)}
            style={({ pressed }) => ({
              height: 48,
              width: 44,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: pressed || (pendingId && !isPending) ? 0.55 : 1,
            })}
          >
            <View
              style={{
                width: 32,
                height: 32,
                borderRadius: 16,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: isAttached ? colors.accent : colors.surface1,
                borderWidth: isAttached ? 0 : 1,
                borderColor: colors.border,
              }}
            >
              <Icon
                name={icon}
                size={17}
                color={isAttached ? colors.accentForeground : colors.foreground}
              />
            </View>
          </Pressable>
        );
      return (
        <SmallButton
          label={label}
          icon={icon}
          selected={isAttached}
          primary={inPreview && !isAttached}
          disabled={pendingId !== null || updating}
          compact={compact}
          theme={theme}
          onPress={() => void handleToggleAttach(item)}
        />
      );
    }
    return navigation?.openAgent ? (
      <SmallButton
        label={t('openConversation')}
        icon="ExternalLink"
        iconOnly={compact && !inPreview}
        compact={compact}
        theme={theme}
        onPress={() =>
          navigation.openAgent({
            agentId: item.agentId,
            ...(navigation.supportsFocusHost ? { focusHost: true } : {}),
          })
        }
      />
    ) : null;
  };

  return (
    <View
      onLayout={({ nativeEvent: { layout } }) => {
        setWidth(layout.width);
        setShort(layout.height < 390);
      }}
      style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}
    >
      {search.stream}
      {choosing && (
        <ProjectPicker
          theme={theme}
          hostId={host.id}
          compact={compact}
          scope={scope}
          includeArchived={includeArchived}
          excludeAgentId={targetAgentId}
          allowDirectory={hasWorkspaceScope}
          onBack={() => choose(scope)}
          onSelect={choose}
        />
      )}
      <View
        style={{ flex: 1, minHeight: 0, display: detail || choosing ? 'none' : 'flex' }}
        accessibilityElementsHidden={!!detail || choosing}
        importantForAccessibility={detail || choosing ? 'no-hide-descendants' : 'auto'}
      >
        <View
          style={{
            paddingHorizontal: pad,
            paddingTop: compact ? 8 : 12,
            paddingBottom: compact ? 4 : 8,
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
              minHeight: compact ? 44 : 38,
              borderRadius: 9,
              borderWidth: 1,
              borderColor: searchFocused ? colors.accent : colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <Icon name="Search" size={16} color={colors.foregroundMuted} />
            <TextInput
              ref={searchRef}
              value={query}
              onChangeText={setQuery}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => {
                setSearchFocused(false);
                setHighlightId(null);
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
                setHighlightId(items[next]!.agentId);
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
              autoFocus={!layout.compact}
              accessibilityHint={
                layout.platform === 'web' && targetComposer ? t('keys') : undefined
              }
              autoCapitalize="none"
              autoCorrect={false}
              maxLength={300}
              returnKeyType="search"
              placeholder={
                titlesOnly
                  ? t('searchTitles')
                  : compact
                    ? t('compactSearch')
                    : t('searchPlaceholder')
              }
              placeholderTextColor={colors.foregroundMuted}
              accessibilityLabel={t('search')}
              style={{
                flex: 1,
                minWidth: 0,
                color: colors.foreground,
                fontSize: compact ? Math.max(16, base) : base,
                paddingVertical: 8,
                outlineWidth: 0,
                outlineStyle: 'solid',
              }}
            />
            {query.length > 0 && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('clearSearch')}
                onPress={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }}
                hitSlop={6}
                style={{ padding: compact ? 8 : 3 }}
              >
                <Icon name="X" size={15} color={colors.foregroundMuted} />
              </Pressable>
            )}
            <Filter
              label={t('titlesOnly')}
              checked={titlesOnly}
              theme={theme}
              compact={compact}
              onPress={() => setTitlesOnly(!titlesOnly)}
            />
          </View>
          <ScopeBar
            theme={theme}
            compact={compact}
            narrow={width > 0 && width < 410}
            hasContext={hasContext}
            scope={scope}
            onChange={choose}
            onChoose={() => {
              searchRef.current?.blur();
              setChoosing(true);
            }}
            includeArchived={includeArchived}
            onArchive={() => setIncludeArchived((value) => !value)}
          />
          {!targetComposer && !compact && (
            <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>{t('noTargetHint')}</Text>
          )}
        </View>

        {items.length === 0 ? (
          <ScrollView
            keyboardShouldPersistTaps="handled"
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{
              flexGrow: 1,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 12,
              padding: 20,
            }}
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
              {pendingList
                ? t('loadingConversations')
                : sessionsQuery.isError
                  ? t('historyUnavailable')
                  : progress?.error || progress?.failed || progress?.stopped
                    ? t('partialEmpty')
                    : progress?.more
                      ? t('noRecent')
                      : !settledQuery && scope !== 'all' && includeArchived
                        ? t(scope === 'workspace' ? 'emptyDirectory' : 'emptyProject')
                        : t('noConversations')}
            </Text>
            {sessionsQuery.isError ? (
              <SmallButton
                label={t('retry')}
                compact={compact}
                theme={theme}
                onPress={() => void sessionsQuery.refetch()}
              />
            ) : !pendingList ? (
              <View style={{ alignItems: 'center', gap: 8 }}>
                {scope !== 'all' && (
                  <SmallButton
                    label={settledQuery ? t('showAllProjects') : t('viewAllProjects')}
                    icon="Folders"
                    compact={compact}
                    theme={theme}
                    onPress={() => choose('all')}
                  />
                )}
                {titlesOnly && !!settledQuery && (
                  <SmallButton
                    label={t('searchMore')}
                    compact={compact}
                    theme={theme}
                    onPress={() => setTitlesOnly(false)}
                  />
                )}
                {(!includeArchived || (scope === 'all' && !!query && !titlesOnly)) && (
                  <SmallButton
                    label={!includeArchived ? t('includeArchived') : t('clearSearch')}
                    compact={compact}
                    theme={theme}
                    onPress={() => (!includeArchived ? setIncludeArchived(true) : setQuery(''))}
                  />
                )}
              </View>
            ) : null}
          </ScrollView>
        ) : (
          <View style={{ flexDirection: 'row', flex: 1, minHeight: 0 }}>
            <FlatList
              ListFooterComponent={
                sessionsQuery.hasNextPage || sessionsQuery.isFetchNextPageError ? (
                  <View style={{ alignItems: 'center', paddingTop: 12 }}>
                    <SmallButton
                      theme={theme}
                      compact={compact}
                      disabled={sessionsQuery.isFetching || updating}
                      label={
                        sessionsQuery.isFetchNextPageError
                          ? t('retry')
                          : sessionsQuery.isFetchingNextPage
                            ? t('loadingConversations')
                            : t('loadMore')
                      }
                      onPress={() => void sessionsQuery.fetchNextPage()}
                    />
                  </View>
                ) : null
              }
              ref={listRef}
              onScrollToIndexFailed={({ index, averageItemLength }) =>
                listRef.current?.scrollToOffset({ offset: averageItemLength * index })
              }
              style={{ flex: 1, minWidth: 0, minHeight: 0, opacity: updating ? 0.65 : 1 }}
              contentContainerStyle={{ paddingHorizontal: pad - 6, paddingBottom: 16 }}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              data={items}
              keyExtractor={(item) => item.agentId}
              renderItem={({ item, index }) => {
                const active = expandedId === item.agentId;
                const { group, rank } = ranked[index]!;
                const start = index === 0 || group !== ranked[index - 1]?.group;
                return (
                  <View>
                    {start && (
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: 'center',
                          gap: 8,
                          paddingHorizontal: 7,
                          paddingTop: index ? 16 : 12,
                          paddingBottom: 4,
                        }}
                      >
                        <Text
                          accessibilityRole="header"
                          numberOfLines={1}
                          style={{
                            color: colors.foregroundMuted,
                            fontWeight: '600',
                            fontSize: sm,
                          }}
                        >
                          {t(group)}
                        </Text>
                        <View style={{ height: 1, flex: 1, backgroundColor: colors.border }} />
                      </View>
                    )}
                    <ResultRow
                      theme={theme}
                      compact={compact}
                      item={item}
                      hostId={host.id}
                      locale={locale}
                      query={settledQuery}
                      rank={rank}
                      duplicate={(counts.get(item.title) ?? 0) > 1}
                      active={active}
                      highlighted={highlight === index}
                      selected={attachedByAgentId.has(item.agentId)}
                      disabled={updating}
                      onPreview={() => {
                        setExpandedId(active ? null : item.agentId);
                        if (compact) searchRef.current?.blur();
                        if (!compact && !split && !active)
                          listRef.current?.scrollToIndex({ index, viewPosition: 0.12 });
                      }}
                      action={rowAction(item)}
                      inline={active && !compact && !split ? preview : null}
                    />
                  </View>
                );
              }}
            />
            {split && expanded && (
              <View
                style={{
                  width: '40%',
                  maxWidth: 510,
                  backgroundColor: colors.surface1,
                  borderLeftWidth: 1,
                  borderLeftColor: colors.border,
                }}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', padding: 14, gap: 10 }}>
                  <Text
                    accessibilityRole="header"
                    numberOfLines={3}
                    style={{ flex: 1, fontSize: base, fontWeight: '600', color: colors.foreground }}
                  >
                    {expanded.title || t('untitled')}
                  </Text>
                  <SmallButton
                    theme={theme}
                    label={t('closePreview')}
                    icon="X"
                    iconOnly
                    onPress={() => setExpandedId(null)}
                  />
                </View>
                <ScrollView key={expanded.agentId} style={{ flex: 1 }}>
                  {preview}
                </ScrollView>
              </View>
            )}
          </View>
        )}
        {!!showStatus && (
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              minHeight: compact ? 40 : 32,
              paddingVertical: short ? 2 : 6,
              paddingHorizontal: pad,
              borderTopWidth: 1,
              borderTopColor: colors.border,
            }}
          >
            <Text
              numberOfLines={2}
              style={{
                flex: 1,
                fontSize: sm,
                color:
                  progress?.error || progress?.failed
                    ? colors.statusWarning
                    : colors.foregroundMuted,
              }}
            >
              {search.running
                ? progress?.deep && progress.total
                  ? t('searchingAll', { scanned: progress.scanned, total: progress.total })
                  : t('searching')
                : progress?.error
                  ? t('searchFailed')
                  : progress?.stopped
                    ? t('stopped')
                    : progress?.failed
                      ? t('incomplete', { count: progress.failed })
                      : t('searchedRecent')}
            </Text>
            <SmallButton
              label={
                search.running
                  ? t('stop')
                  : progress?.error || !progress?.more
                    ? t('retry')
                    : t('searchAll')
              }
              onPress={
                search.running
                  ? search.stop
                  : progress?.error || !progress?.more
                    ? search.retry
                    : search.searchAll
              }
              compact={compact}
              theme={theme}
              disabled={updating}
            />
          </View>
        )}
        {layout.platform === 'web' &&
          !compact &&
          !short &&
          targetComposer &&
          !attachedCount &&
          !showStatus &&
          !!items.length && (
            <View
              style={{
                paddingHorizontal: pad,
                paddingVertical: 8,
                borderTopWidth: 1,
                borderTopColor: colors.border,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>{t('keys')}</Text>
            </View>
          )}
        {targetComposer && attachedCount > 0 && (
          <SelectionBar
            composer={targetComposer}
            count={attachedCount}
            busy={pendingId !== null}
            compact={compact}
            theme={theme}
            done={close ? t('done') : t('returnToChat')}
            onDone={handleReturnToComposer}
            onExpand={() => searchRef.current?.blur()}
          />
        )}
      </View>
      {detail && !choosing && (
        <View
          style={{
            flex: 1,
            minHeight: 0,
            backgroundColor: colors.surface0,
          }}
        >
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderBottomWidth: 1,
              borderBottomColor: colors.border,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('back')}
              onPress={() => setExpandedId(null)}
              style={({ pressed }) => ({
                width: 44,
                height: 44,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: pressed ? 0.5 : 1,
              })}
            >
              <Icon name="ChevronLeft" size={22} color={colors.foreground} />
            </Pressable>
            <Text
              accessibilityRole="header"
              numberOfLines={2}
              style={{ flex: 1, fontSize: base + 1, fontWeight: '600', color: colors.foreground }}
            >
              {detail.title || t('untitled')}
            </Text>
            {rowAction(detail, true)}
          </View>
          <ScrollView
            key={detail.agentId}
            style={{ flex: 1, minHeight: 0 }}
            keyboardShouldPersistTaps="handled"
          >
            {preview}
          </ScrollView>
        </View>
      )}
    </View>
  );
}
