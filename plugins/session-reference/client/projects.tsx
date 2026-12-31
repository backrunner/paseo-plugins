import { useRpc, type PluginHostProps } from '@getpaseo/plugin/client';
import { FlatList, Icon, TextInput } from '@getpaseo/plugin/client/ui';
import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Pressable, Text, View, type FlatList as NativeList } from 'react-native';
import { listProjects, type ProjectOption } from '../shared/contracts';
import { searchWords } from '../shared/search';
import { Filter, SmallButton } from './controls';
import { useCopy } from './messages';
import { Highlight } from './preview';

export type Scope = 'project' | 'all' | 'workspace' | ProjectOption;
type Theme = PluginHostProps['theme'];

export function ScopeBar({
  theme,
  compact,
  narrow,
  hasContext,
  scope,
  onChange,
  onChoose,
  includeArchived,
  onArchive,
}: {
  theme: Theme;
  compact: boolean;
  narrow: boolean;
  hasContext: boolean;
  scope: Scope;
  onChange(scope: Scope): void;
  onChoose(): void;
  includeArchived: boolean;
  onArchive(): void;
}) {
  const t = useCopy();
  const { colors } = theme;
  const custom = scope === 'workspace' || typeof scope === 'object';
  const tab = (label: string, selected: boolean, onPress: () => void, picker = false) => (
    <Pressable
      accessibilityRole={picker ? 'button' : 'tab'}
      accessibilityLabel={picker && !custom ? t('chooseProject') : label}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={(state) => ({
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
        gap: 3,
        flexShrink: picker ? 1 : 0,
        minWidth: 0,
        flexGrow: compact ? 1 : 0,
        paddingHorizontal: narrow ? 6 : 10,
        minHeight: compact ? 40 : 29,
        borderRadius: 6,
        backgroundColor: selected
          ? colors.surface0
          : state.pressed || ('hovered' in state && state.hovered)
            ? colors.surface2
            : 'transparent',
        borderColor: selected ? colors.border : 'transparent',
        borderWidth: 1,
      })}
    >
      <Text
        numberOfLines={1}
        style={{
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: selected ? '600' : '500',
          flexShrink: 1,
          color: selected ? colors.foreground : colors.foregroundMuted,
        }}
      >
        {label}
      </Text>
      {picker && (
        <Icon
          name="ChevronDown"
          size={13}
          color={selected ? colors.foreground : colors.foregroundMuted}
        />
      )}
    </Pressable>
  );
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: narrow ? 6 : 12 }}>
      <View
        style={{
          flexDirection: 'row',
          flexShrink: 1,
          flexGrow: compact ? 1 : 0,
          minWidth: 0,
          borderRadius: 8,
          padding: 2,
          backgroundColor: colors.surface1,
        }}
      >
        {hasContext && tab(t('currentProject'), scope === 'project', () => onChange('project'))}
        {tab(t('allProjects'), scope === 'all', () => onChange('all'))}
        {tab(
          typeof scope === 'object'
            ? scope.name
            : scope === 'workspace'
              ? t('directory')
              : narrow
                ? t('chooseShort')
                : t('chooseProject'),
          custom,
          onChoose,
          true,
        )}
      </View>
      <View style={{ marginLeft: 'auto' }}>
        <Filter
          label={t('includeArchived')}
          checked={includeArchived}
          theme={theme}
          compact={compact}
          iconOnly={compact}
          onPress={onArchive}
        />
      </View>
    </View>
  );
}

export function ProjectPicker({
  theme,
  hostId,
  compact,
  scope,
  includeArchived,
  excludeAgentId,
  allowDirectory,
  onBack,
  onSelect,
}: {
  theme: Theme;
  hostId: string;
  compact: boolean;
  scope: Scope;
  includeArchived: boolean;
  excludeAgentId?: string;
  allowDirectory: boolean;
  onBack(): void;
  onSelect(scope: Scope): void;
}) {
  const t = useCopy();
  const { colors } = theme;
  const base = theme.fontSize?.base ?? 14;
  const sm = theme.fontSize?.sm ?? 12;
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(-1);
  const list = useRef<NativeList<ProjectOption>>(null);
  const load = useRpc(listProjects);
  const projects = useQuery({
    queryKey: ['session-reference-projects', hostId, includeArchived, excludeAgentId],
    queryFn: () => load({ includeArchived, excludeAgentId }),
    staleTime: 30_000,
    retry: false,
  });
  const words = searchWords(query);
  const options = (projects.data?.projects ?? []).filter(({ name, directory }) => {
    const text = (name + ' ' + directory).toLowerCase();
    return words.every((word) => text.includes(word));
  });
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', padding: 12, gap: 10 }}>
        <SmallButton
          theme={theme}
          label={t('back')}
          icon="ChevronLeft"
          iconOnly
          compact={compact}
          onPress={onBack}
        />
        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: 'row',
            gap: 8,
            alignItems: 'center',
            backgroundColor: colors.surface1,
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius: 9,
            paddingHorizontal: 12,
            minHeight: compact ? 44 : 38,
          }}
        >
          <Icon name="Search" size={16} color={colors.foregroundMuted} />
          <TextInput
            accessibilityLabel={t('searchProjects')}
            placeholder={t('searchProjects')}
            placeholderTextColor={colors.foregroundMuted}
            autoFocus={!compact}
            autoCapitalize="none"
            autoCorrect={false}
            value={query}
            onChangeText={(value) => {
              setQuery(value);
              setHighlight(-1);
              list.current?.scrollToOffset({ offset: 0, animated: false });
            }}
            onKeyPress={(e) => {
              const { key } = e.nativeEvent;
              if (
                (key !== 'ArrowDown' && key !== 'ArrowUp') ||
                !options.length ||
                ('isComposing' in e.nativeEvent && e.nativeEvent.isComposing)
              )
                return;
              e.preventDefault();
              const index = Math.max(
                0,
                Math.min(options.length - 1, highlight + (key === 'ArrowDown' ? 1 : -1)),
              );
              setHighlight(index);
              list.current?.scrollToIndex({ index, viewPosition: 0.5 });
            }}
            onSubmitEditing={() => {
              const option =
                options[highlight] ?? (words.length && options.length === 1 ? options[0] : null);
              if (option) onSelect(option);
            }}
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: compact ? Math.max(base, 16) : base,
              color: colors.foreground,
              outlineWidth: 0,
              paddingVertical: 8,
            }}
          />
        </View>
      </View>
      {allowDirectory && !words.length && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('scopeOnly')}
          accessibilityState={{ selected: scope === 'workspace' }}
          onPress={() => onSelect('workspace')}
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            paddingHorizontal: 20,
            minHeight: 44,
            borderBottomWidth: 1,
            borderBottomColor: colors.border,
          }}
        >
          <Icon name="FolderOpen" size={16} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foreground, fontSize: base }}>{t('scopeOnly')}</Text>
          {scope === 'workspace' && <Icon name="Check" size={16} color={colors.foreground} />}
        </Pressable>
      )}
      {options.length ? (
        <FlatList
          ref={list}
          data={options}
          keyExtractor={(item) => item.key}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          onScrollToIndexFailed={({ index, averageItemLength }) =>
            list.current?.scrollToOffset({ offset: index * averageItemLength })
          }
          style={{ flex: 1, minHeight: 0 }}
          contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 12 }}
          renderItem={({ item, index }) => {
            const selected = typeof scope === 'object' && scope.key === item.key;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={item.name}
                accessibilityHint={item.directory}
                accessibilityState={{ selected }}
                onPress={() => onSelect(item)}
                style={(state) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 10,
                  padding: 10,
                  borderRadius: 8,
                  backgroundColor:
                    state.pressed || index === highlight || ('hovered' in state && state.hovered)
                      ? colors.surface2
                      : selected
                        ? colors.surface1
                        : 'transparent',
                })}
              >
                <Icon
                  name={selected ? 'Check' : 'Folder'}
                  size={16}
                  color={selected ? colors.foreground : colors.foregroundMuted}
                />
                <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                  <Text
                    numberOfLines={1}
                    style={{ color: colors.foreground, fontSize: base, fontWeight: '600' }}
                  >
                    <Highlight value={item.name} query={query} theme={theme} />
                  </Text>
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    style={{ color: colors.foregroundMuted, fontSize: sm }}
                  >
                    <Highlight value={item.directory} query={query} theme={theme} />
                  </Text>
                </View>
                <Text style={{ color: colors.foregroundMuted, fontSize: sm }}>{item.count}</Text>
              </Pressable>
            );
          }}
        />
      ) : (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 }}>
          <Text style={{ fontSize: base, color: colors.foregroundMuted }}>
            {projects.isPending
              ? t('loadingProjects')
              : projects.isError
                ? t('projectsError')
                : t('noProjects')}
          </Text>
          {projects.isError && (
            <SmallButton
              label={t('retry')}
              theme={theme}
              compact={compact}
              onPress={() => void projects.refetch()}
            />
          )}
        </View>
      )}
    </View>
  );
}
