import {
  useComposers,
  useRpc,
  useTranslation,
  type PluginComposer,
  type PluginScreenProps,
} from '@getpaseo/plugin/client';
import {
  FlatList,
  Icon,
  ProviderIcon,
  ScrollView,
  TextInput,
  useToast,
} from '@getpaseo/plugin/client/ui';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  listSessions,
  prepareSession,
  previewSession,
  type PreviewExcerpt,
  type SessionSummary,
} from '../shared/contracts';
import { SOURCE_ID } from './composer';
import { messages, useCopy } from './messages';
import {
  directoryName,
  extractAttachedAgentId,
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
  const colors = theme.colors;
  const compact = layout.compact;
  const { t, locale } = useTranslation(messages);
  const toast = useSafeToast();

  const targetAgentId = paramString(params, 'targetAgentId');
  const workspaceId = paramString(params, 'workspaceId');
  const workspaceCwd = paramString(params, 'cwd');
  const initialQuery = paramString(params, 'query') ?? '';
  const hasWorkspaceScope = Boolean(workspaceId || workspaceCwd);

  const [query, setQuery] = useState(initialQuery);
  const settledQuery = useDebounced(query, 200);
  const [scope, setScope] = useState<'workspace' | 'all'>(hasWorkspaceScope ? 'workspace' : 'all');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  useEffect(() => {
    setScope(hasWorkspaceScope ? 'workspace' : 'all');
  }, [hasWorkspaceScope, workspaceId, workspaceCwd]);

  const targetedComposers = useSafeComposers(
    targetAgentId ? { agentId: targetAgentId } : { focused: true },
  );
  const targetComposer = targetedComposers[0] ?? null;

  const attachedByAgentId = useMemo(() => {
    const map = new Map<string, string>();
    const attachments = Array.isArray(targetComposer?.attachments)
      ? targetComposer.attachments
      : [];
    for (const att of attachments) {
      if (!att || att.sourceId !== SOURCE_ID || !att.item) continue;
      const id = extractAttachedAgentId(att.item);
      if (id) map.set(id, att.item.id);
    }
    return map;
  }, [targetComposer]);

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
        query: settledQuery.trim().slice(0, 300),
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
    if (!targetComposer || typeof targetComposer.focus !== 'function') return;
    void Promise.resolve(targetComposer.focus()).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : t('historyUnavailable'));
    });
  }, [targetComposer, t, toast]);

  const items = sessionsQuery.data?.items ?? [];
  const attachedCount = attachedByAgentId.size;
  const pad = compact ? 12 : 20;

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Search and filter header */}
      <View
        style={{
          paddingHorizontal: pad,
          paddingTop: compact ? 10 : 14,
          paddingBottom: 10,
          gap: 10,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
            paddingHorizontal: 12,
            minHeight: compact ? 42 : 38,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Icon name="Search" size={15} color={colors.foregroundMuted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t('searchPlaceholder')}
            placeholderTextColor={colors.foregroundMuted}
            accessibilityLabel={t('search')}
            style={{
              flex: 1,
              minWidth: 0,
              color: colors.foreground,
              fontSize: 14,
              paddingVertical: compact ? 9 : 8,
            }}
          />
          {query.length > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('clearSearch')}
              onPress={() => setQuery('')}
              hitSlop={8}
              style={{ padding: 2 }}
            >
              <Icon name="X" size={14} color={colors.foregroundMuted} />
            </Pressable>
          )}
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0 }}
          contentContainerStyle={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}
        >
          {hasWorkspaceScope && (
            <>
              <FilterChip
                label={t('scopeWorkspace')}
                selected={scope === 'workspace'}
                compact={compact}
                colors={colors}
                onPress={() => setScope('workspace')}
              />
              <FilterChip
                label={t('scopeAll')}
                selected={scope === 'all'}
                compact={compact}
                colors={colors}
                onPress={() => setScope('all')}
              />
            </>
          )}
          <FilterChip
            label={t('includeArchived')}
            icon="Archive"
            selected={includeArchived}
            compact={compact}
            colors={colors}
            onPress={() => setIncludeArchived((v) => !v)}
          />
        </ScrollView>

        {!targetComposer && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t('noTargetHint')}</Text>
        )}
      </View>

      {/* Main list */}
      {sessionsQuery.isPending ? (
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 14 }}>
            {t('loadingConversations')}
          </Text>
        </View>
      ) : sessionsQuery.isError ? (
        <View
          style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, gap: 12 }}
        >
          <Text
            accessibilityRole="alert"
            style={{ color: colors.statusDanger, textAlign: 'center' }}
          >
            {t('historyUnavailable')}
          </Text>
          <SmallButton
            label={t('retry')}
            compact={compact}
            colors={colors}
            onPress={() => void sessionsQuery.refetch()}
          />
        </View>
      ) : items.length === 0 ? (
        <View
          style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, gap: 12 }}
        >
          <Text style={{ color: colors.foregroundMuted, textAlign: 'center' }}>
            {t('noConversations')}
          </Text>
          {hasWorkspaceScope && scope === 'workspace' && (
            <SmallButton
              label={t('showAllWorkspaces')}
              compact={compact}
              colors={colors}
              onPress={() => setScope('all')}
            />
          )}
        </View>
      ) : (
        <FlatList
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ padding: pad, paddingBottom: compact ? 24 : 20, gap: 10 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          data={items}
          keyExtractor={(item) => item.agentId}
          renderItem={({ item }) => {
            const isAttached = attachedByAgentId.has(item.agentId);
            const isExpanded = expandedId === item.agentId;
            const isPending = pendingId === item.agentId;
            const place = item.workspaceName?.trim() || directoryName(item.cwd);
            const relTime = timeLabel(item.lastUserMessageAt || item.updatedAt, locale);

            return (
              <View
                style={{
                  borderRadius: 10,
                  borderWidth: 1,
                  borderColor: isAttached ? colors.accent : colors.border,
                  backgroundColor: colors.surface1,
                  overflow: 'hidden',
                }}
              >
                <View
                  style={{
                    padding: compact ? 12 : 14,
                    gap: 10,
                    flexDirection: compact ? 'column' : 'row',
                    alignItems: compact ? 'stretch' : 'center',
                    justifyContent: 'space-between',
                  }}
                >
                  <View
                    style={{
                      ...(compact ? {} : { flex: 1 }),
                      minWidth: 0,
                      flexDirection: 'row',
                      gap: 10,
                      alignItems: 'flex-start',
                    }}
                  >
                    <View
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 6,
                        backgroundColor: colors.surface2,
                        alignItems: 'center',
                        justifyContent: 'center',
                        marginTop: 1,
                        flexShrink: 0,
                      }}
                    >
                      {hasProviderIcon ? (
                        <ProviderIcon provider={item.provider} hostId={host.id} size={16} />
                      ) : (
                        <Icon name="MessagesSquare" size={15} color={colors.foregroundMuted} />
                      )}
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <View
                        style={{
                          flexDirection: 'row',
                          alignItems: compact ? 'flex-start' : 'center',
                          gap: 6,
                        }}
                      >
                        <Text
                          numberOfLines={compact ? 2 : 1}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            color: colors.foreground,
                            fontSize: 14,
                            lineHeight: 20,
                            fontWeight: '600',
                          }}
                        >
                          {item.title || t('untitled')}
                        </Text>
                        <Text
                          style={{
                            flexShrink: 0,
                            color: colors.foregroundMuted,
                            fontSize: 12,
                            lineHeight: 20,
                          }}
                        >
                          {item.identifier}
                        </Text>
                      </View>
                      <View
                        style={{
                          flexDirection: 'row',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          gap: compact ? 6 : 8,
                        }}
                      >
                        <Text
                          numberOfLines={1}
                          style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: 12 }}
                        >
                          {place}
                        </Text>
                        {item.model && (
                          <Text
                            numberOfLines={1}
                            style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: 12 }}
                          >
                            {item.model}
                          </Text>
                        )}
                        {relTime !== '' && (
                          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                            {relTime}
                          </Text>
                        )}
                        {item.status === 'running' && (
                          <Badge
                            label={t('runningBadge')}
                            tone={colors.statusWarning}
                            surface={colors.surface2}
                          />
                        )}
                        {item.archived && (
                          <Badge
                            label={t('archivedBadge')}
                            tone={colors.foregroundMuted}
                            surface={colors.surface2}
                          />
                        )}
                      </View>
                    </View>
                  </View>

                  <View
                    style={{
                      flexDirection: 'row',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: compact ? 'flex-end' : 'flex-start',
                      gap: 8,
                      ...(compact
                        ? {
                            borderTopWidth: 1,
                            borderTopColor: colors.border,
                            paddingTop: 10,
                          }
                        : { flexShrink: 0 }),
                    }}
                  >
                    <SmallButton
                      label={isExpanded ? t('hidePreview') : t('preview')}
                      icon={isExpanded ? 'ChevronUp' : 'Eye'}
                      compact={compact}
                      fill={compact}
                      colors={colors}
                      onPress={() =>
                        setExpandedId((curr) => (curr === item.agentId ? null : item.agentId))
                      }
                    />
                    {targetComposer ? (
                      <SmallButton
                        label={
                          isPending ? t('attaching') : isAttached ? t('attached') : t('attach')
                        }
                        icon={isAttached ? 'Check' : 'Plus'}
                        primary={!isAttached}
                        selected={isAttached}
                        disabled={isPending}
                        compact={compact}
                        fill={compact}
                        colors={colors}
                        onPress={() => void handleToggleAttach(item)}
                      />
                    ) : navigation?.openAgent ? (
                      <SmallButton
                        label={t('openConversation')}
                        icon="ExternalLink"
                        compact={compact}
                        fill={compact}
                        colors={colors}
                        onPress={() =>
                          navigation.openAgent({
                            agentId: item.agentId,
                            ...(navigation.supportsFocusHost ? { focusHost: true } : {}),
                          })
                        }
                      />
                    ) : null}
                  </View>
                </View>

                {isExpanded && (
                  <PreviewBox
                    colors={colors}
                    isRunning={item.status === 'running'}
                    loading={previewQuery.isPending}
                    error={previewQuery.isError}
                    data={previewQuery.data}
                    locale={locale}
                    t={t}
                  />
                )}
              </View>
            );
          }}
        />
      )}

      {/* Bottom return bar when references are attached */}
      {targetComposer && attachedCount > 0 && (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            paddingHorizontal: pad,
            paddingVertical: compact ? 12 : 12,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              minWidth: 0,
              color: colors.foreground,
              fontSize: 13,
              fontWeight: '500',
            }}
          >
            {t('attachedSummary', { count: attachedCount })}
          </Text>
          <SmallButton
            label={t('returnToChat')}
            icon="ArrowRight"
            primary
            compact={compact}
            colors={colors}
            onPress={handleReturnToComposer}
          />
        </View>
      )}
    </View>
  );
}

type Colors = PluginScreenProps['theme']['colors'];

function FilterChip({
  label,
  icon,
  selected,
  compact,
  colors,
  onPress,
}: {
  label: string;
  icon?: string;
  selected: boolean;
  compact: boolean;
  colors: Colors;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: compact ? 34 : 28,
        paddingHorizontal: compact ? 12 : 10,
        paddingVertical: compact ? 7 : 6,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: selected ? colors.accent : colors.border,
        backgroundColor: selected ? colors.surface2 : pressed ? colors.surface1 : 'transparent',
      })}
    >
      {icon && (
        <Icon name={icon} size={13} color={selected ? colors.accent : colors.foregroundMuted} />
      )}
      <Text
        style={{
          color: selected ? colors.accent : colors.foreground,
          fontSize: 12,
          fontWeight: selected ? '600' : '400',
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function Badge({ label, tone, surface }: { label: string; tone: string; surface: string }) {
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: surface,
      }}
    >
      <Text style={{ color: tone, fontSize: 11, fontWeight: '500' }}>{label}</Text>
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
  fill = false,
  colors,
  onPress,
}: {
  label: string;
  icon?: string;
  primary?: boolean;
  selected?: boolean;
  disabled?: boolean;
  compact?: boolean;
  fill?: boolean;
  colors: Colors;
  onPress(): void;
}) {
  const fg = primary ? colors.accentForeground : selected ? colors.accent : colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        minHeight: compact ? 38 : 30,
        paddingHorizontal: compact ? 12 : 10,
        paddingVertical: compact ? 8 : 7,
        borderRadius: 6,
        borderWidth: primary ? 0 : 1,
        borderColor: selected ? colors.accent : colors.border,
        backgroundColor: primary
          ? colors.accent
          : selected || pressed
            ? colors.surface2
            : colors.surface0,
        opacity: disabled ? 0.55 : pressed ? 0.85 : 1,
        ...(fill ? { flex: 1, minWidth: 104 } : { flexShrink: 0 }),
      })}
    >
      {icon && <Icon name={icon} size={13} color={fg} />}
      <Text numberOfLines={1} style={{ flexShrink: 1, color: fg, fontSize: 12, fontWeight: '600' }}>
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
  colors,
  locale,
  t,
}: {
  excerpt: PreviewExcerpt;
  colors: Colors;
  locale: string;
  t: CopyFn;
}) {
  return (
    <View style={{ gap: 2 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: '600' }}>
          {roleLabel(excerpt.type, t)}
        </Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          {timeLabel(excerpt.timestamp, locale)}
        </Text>
      </View>
      <Text numberOfLines={3} style={{ color: colors.foreground, fontSize: 12, lineHeight: 17 }}>
        {excerpt.text}
        {excerpt.truncated ? '…' : ''}
      </Text>
    </View>
  );
}

function PreviewBox({
  colors,
  isRunning,
  loading,
  error,
  data,
  locale,
  t,
}: {
  colors: Colors;
  isRunning: boolean;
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
  return (
    <View
      style={{
        borderTopWidth: 1,
        borderTopColor: colors.border,
        backgroundColor: colors.surface0,
        paddingHorizontal: 14,
        paddingVertical: 10,
        gap: 8,
      }}
    >
      {isRunning && (
        <Text style={{ color: colors.statusWarning, fontSize: 12 }}>{t('runningCutoffHint')}</Text>
      )}
      {loading ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t('previewLoading')}</Text>
      ) : error || !data || data.error === 'history-unavailable' ? (
        <Text style={{ color: colors.statusDanger, fontSize: 12 }}>{t('previewFailed')}</Text>
      ) : data.error === 'empty-history' || (!data.initial && data.recent.length === 0) ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t('previewEmpty')}</Text>
      ) : (
        <>
          {data.initial && (
            <View style={{ gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: '600' }}>
                {t('initialRequestLabel')}
              </Text>
              <ExcerptRow excerpt={data.initial} colors={colors} locale={locale} t={t} />
            </View>
          )}
          {data.recent.length > 0 && (
            <View style={{ gap: 6 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: '600' }}>
                {t('latestMessagesLabel')}
              </Text>
              {data.recent.map((excerpt) => (
                <ExcerptRow
                  key={excerpt.seq}
                  excerpt={excerpt}
                  colors={colors}
                  locale={locale}
                  t={t}
                />
              ))}
            </View>
          )}
          {data.hasMoreHistory && (
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {t('moreHistoryHint')}
            </Text>
          )}
        </>
      )}
    </View>
  );
}
