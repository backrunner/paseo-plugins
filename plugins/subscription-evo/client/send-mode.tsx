import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Icon } from '@getpaseo/plugin/client/ui';
import type { PluginHostProps } from '@getpaseo/plugin/client';
import type { Trigger } from '../shared/model';
import { useCopy } from './messages';

/** Compact segmented mode selector with themed icons. */
export function SendMode({
  theme,
  compact,
  value,
  disabled,
  onChange,
}: {
  theme: PluginHostProps['theme'];
  compact: boolean;
  value: Trigger['kind'];
  disabled: boolean;
  onChange(value: Trigger['kind']): void;
}) {
  const c = useCopy();
  const [hovered, setHovered] = useState<Trigger['kind'] | null>(null);
  const visibleModes: readonly Trigger['kind'][] = ['at', 'quota', 'idle'];
  const catalog: Record<Trigger['kind'], { title: string; icon: string }> = {
    at: { title: c('定时', 'At a time'), icon: 'Clock' },
    quota: { title: c('额度恢复', 'After quota'), icon: 'Gauge' },
    idle: { title: c('空闲时', 'When idle'), icon: 'MessageSquare' },
  };
  return (
    <View
      accessibilityLabel={c('发送条件', 'Send when')}
      style={{
        flexDirection: 'row',
        padding: 3,
        gap: 3,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      {visibleModes.map((mode) => {
        const { title, icon } = catalog[mode];
        const active = value === mode;
        return (
          <Pressable
            key={mode}
            accessibilityRole="button"
            accessibilityLabel={title}
            accessibilityState={{ selected: active, disabled }}
            disabled={disabled}
            onPress={() => onChange(mode)}
            onHoverIn={() => setHovered(mode)}
            onHoverOut={() => setHovered((current) => (current === mode ? null : current))}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              minHeight: compact ? 36 : 30,
              flexDirection: 'row',
              gap: compact ? 4 : 5,
              alignItems: 'center',
              justifyContent: 'center',
              paddingHorizontal: compact ? 4 : 6,
              paddingVertical: 5,
              borderRadius: 6,
              opacity: disabled ? 0.5 : 1,
              backgroundColor: active
                ? theme.colors.surface2
                : pressed || hovered === mode
                  ? theme.colors.surface0
                  : 'transparent',
              borderWidth: active ? 1 : 0,
              borderColor: active ? theme.colors.border : 'transparent',
            })}
          >
            <Icon
              name={icon}
              size={13}
              color={active ? theme.colors.foreground : theme.colors.foregroundMuted}
            />
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                fontSize: compact ? 12 : 13,
                lineHeight: compact ? 16 : 18,
                textAlign: 'center',
                color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontWeight: active ? '600' : '400',
              }}
            >
              {title}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
