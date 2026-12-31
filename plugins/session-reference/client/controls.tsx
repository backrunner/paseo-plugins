import { SOURCE_ID } from './presentation';
import type { PluginHostProps, PluginComposer } from '@getpaseo/plugin/client';
import { Icon, ProviderIcon, ScrollView } from '@getpaseo/plugin/client/ui';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useCopy } from './messages';

const hasProviderIcon = typeof ProviderIcon === 'function';
export function SessionIcon({
  hostId,
  provider,
  size,
  theme,
}: {
  hostId: string;
  provider: string;
  size: number;
  theme: Theme;
}) {
  return hasProviderIcon ? (
    <ProviderIcon
      provider={provider}
      hostId={hostId}
      size={size}
      color={theme.colors.foregroundMuted}
    />
  ) : (
    <Icon name="MessagesSquare" size={size} color={theme.colors.foregroundMuted} />
  );
}

type Theme = PluginHostProps['theme'];

export function Filter({
  label,
  checked,
  iconOnly,
  theme,
  compact,
  onPress,
}: {
  label: string;
  checked: boolean;
  iconOnly?: boolean;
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
        minHeight: compact ? 44 : 28,
        minWidth: iconOnly ? 44 : undefined,
        justifyContent: 'center',
        opacity: pressed ? 0.7 : 1,
      })}
    >
      {iconOnly && (
        <Icon
          name="Archive"
          size={16}
          color={checked ? colors.foreground : colors.foregroundMuted}
        />
      )}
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
      {!iconOnly && (
        <Text
          style={{
            fontSize: theme.fontSize?.sm ?? 12,
            color: checked ? colors.foreground : colors.foregroundMuted,
          }}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
}

export function Badge({ label, tone, theme }: { label: string; tone: string; theme: Theme }) {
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

export function SmallButton({
  label,
  icon,
  iconOnly,
  primary,
  selected,
  disabled,
  compact = false,
  theme,
  onPress,
}: {
  label: string;
  icon?: string;
  iconOnly?: boolean;
  primary?: boolean;
  selected?: boolean;
  disabled?: boolean;
  compact?: boolean;
  theme: Theme;
  onPress(): void;
}) {
  const { colors } = theme;
  const fg = primary || selected ? colors.accentForeground : colors.foreground;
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
        minHeight: compact ? 44 : 30,
        minWidth: compact ? 44 : 30,
        paddingHorizontal: compact ? 9 : 10,
        paddingVertical: compact ? 8 : 7,
        borderRadius: 6,
        borderWidth: primary || selected ? 0 : 1,
        borderColor: selected ? colors.accent : colors.border,
        backgroundColor:
          primary || selected
            ? colors.accent
            : state.pressed || ('hovered' in state && state.hovered)
              ? colors.surface2
              : colors.surface0,
        opacity: disabled ? 0.55 : state.pressed ? 0.85 : 1,
        flexShrink: 0,
      })}
    >
      {icon && <Icon name={icon} size={iconOnly ? 17 : 13} color={fg} />}
      {!iconOnly && (
        <Text
          numberOfLines={1}
          style={{
            flexShrink: 1,
            color: fg,
            fontSize: theme.fontSize?.sm ?? 12,
            fontWeight: '600',
          }}
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
}

export function SelectionBar({
  composer,
  count,
  busy,
  compact,
  theme,
  done,
  onDone,
  onExpand,
}: {
  composer: PluginComposer;
  count: number;
  busy: boolean;
  compact: boolean;
  theme: Theme;
  done: string;
  onDone(): void;
  onExpand(): void;
}) {
  const { colors } = theme;
  const t = useCopy();
  const [open, setOpen] = useState(false);
  const entries = composer.attachments.filter((att) => att.sourceId === SOURCE_ID);
  const selected = entries.map(({ item }) => {
    const duplicate = entries.some(
      (entry) => entry.item.id !== item.id && entry.item.title === item.title,
    );
    const source = [duplicate && item.identifier, item.subtitle].filter(Boolean).join(' · ');
    return (
      <Pressable
        key={item.id}
        accessibilityRole="button"
        accessibilityLabel={t('removeNamed', { title: item.title })}
        accessibilityHint={source}
        disabled={busy}
        onPress={() => composer.removeAttachment({ sourceId: SOURCE_ID, itemId: item.id })}
        style={({ pressed }) => ({
          flexDirection: 'row',
          alignItems: 'center',
          gap: 8,
          minHeight: compact ? 48 : 30,
          paddingHorizontal: compact ? 0 : 9,
          maxWidth: compact ? undefined : 206,
          backgroundColor: pressed ? colors.surface2 : compact ? colors.surface1 : colors.surface0,
          borderWidth: compact ? 0 : 1,
          borderBottomWidth: 1,
          borderColor: colors.border,
          borderRadius: compact ? 0 : 7,
        })}
      >
        <View
          style={{
            flex: compact ? 1 : undefined,
            flexShrink: 1,
            minWidth: 0,
            gap: 2,
            paddingVertical: 4,
          }}
        >
          <Text
            numberOfLines={compact ? 2 : 1}
            style={{
              color: colors.foreground,
              fontSize: compact ? (theme.fontSize?.base ?? 14) : (theme.fontSize?.sm ?? 12),
            }}
          >
            {item.title}
          </Text>
          {!!source && (compact || duplicate) && (
            <Text
              numberOfLines={1}
              style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}
            >
              {source}
            </Text>
          )}
        </View>
        <Icon name="X" size={compact ? 17 : 13} color={colors.foregroundMuted} />
      </Pressable>
    );
  });
  return (
    <View
      style={{
        maxHeight: '48%',
        backgroundColor: colors.surface1,
        borderTopWidth: 1,
        borderTopColor: colors.border,
        paddingHorizontal: compact ? 16 : 18,
        paddingVertical: compact ? 6 : 10,
      }}
    >
      {compact && open && (
        <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled">
          {selected}
        </ScrollView>
      )}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
        {compact ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            accessibilityLabel={t('attachedSummary', { count })}
            onPress={() => {
              onExpand();
              setOpen((value) => !value);
            }}
            style={({ pressed }) => ({
              flex: 1,
              flexDirection: 'row',
              gap: 8,
              alignItems: 'center',
              minHeight: 44,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Icon name="Paperclip" size={16} color={colors.foregroundMuted} />
            <Text
              accessibilityLiveRegion="polite"
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: colors.foreground,
                fontWeight: '600',
                fontSize: theme.fontSize?.base ?? 14,
              }}
            >
              {t('attachedCount', { count })}
            </Text>
            <Icon
              name={open ? 'ChevronDown' : 'ChevronUp'}
              size={15}
              color={colors.foregroundMuted}
            />
          </Pressable>
        ) : (
          <>
            <Icon name="Paperclip" size={15} color={colors.foregroundMuted} />
            <Text
              accessibilityLiveRegion="polite"
              accessibilityLabel={t('attachedSummary', { count })}
              style={{
                fontSize: theme.fontSize?.sm ?? 12,
                fontWeight: '600',
                color: colors.foreground,
              }}
            >
              {count}
            </Text>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              style={{ flex: 1 }}
              contentContainerStyle={{ alignItems: 'center', gap: 6 }}
            >
              {selected}
            </ScrollView>
          </>
        )}
        <SmallButton
          label={done}
          icon="ArrowRight"
          primary
          disabled={busy}
          compact={compact}
          theme={theme}
          onPress={onDone}
        />
      </View>
    </View>
  );
}
