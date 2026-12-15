import { useTranslation, type PluginScreenProps } from '@getpaseo/plugin/client';
import { Icon, ScrollView } from '@getpaseo/plugin/client/ui';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import { typography } from './typography';
import { messages } from './messages';
import { SecureWriteForm } from './modal';
import type { SecureWriteClientStore } from './store';

export function createPromptScreen(store: SecureWriteClientStore) {
  return function SecureWritePromptScreen({ theme, layout, params, host }: PluginScreenProps) {
    const { t } = useTranslation(messages);
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const [selectedId, setSelectedId] = useState<string | null>(params.requestId ?? null);

    useEffect(() => {
      if (params.requestId) {
        setSelectedId(params.requestId);
      }
    }, [params.requestId]);

    // Register as screen host so no duplicate Modal stacks over this full-page screen.
    useEffect(() => store.registerHost('screen'), []);

    const activeRequest =
      snap.requests.find((r) => r.requestId === selectedId) ?? snap.requests[0] ?? null;

    const tabNames = snap.requests.map((req) => req.displayPath.split(/[\\/]/).pop());
    const styles = useMemo(() => {
      const c = theme.colors;
      const font = typography(theme);
      return {
        screen: {
          flex: 1,
          backgroundColor: c.surface0,
        } satisfies ViewStyle,
        content: {
          padding: layout.compact ? 16 : 24,
          paddingBottom: layout.compact ? 28 : 24,
        } satisfies ViewStyle,
        column: {
          gap: 16,
          maxWidth: 560,
          width: '100%',
          alignSelf: 'center',
        } satisfies ViewStyle,
        emptyCard: {
          paddingVertical: 36,
          alignItems: 'center',
          gap: 10,
        } satisfies ViewStyle,
        emptyTitle: {
          color: c.foreground,
          fontSize: font.base,
          fontWeight: '600',
          textAlign: 'center',
        } satisfies TextStyle,
        tabRow: {
          flexDirection: 'row',
          flexWrap: 'wrap',
          gap: 6,
        } satisfies ViewStyle,
        tabChip: {
          paddingHorizontal: 9,
          paddingVertical: layout.compact ? 8 : 6,
          minHeight: layout.compact ? 36 : 30,
          maxWidth: '100%',
          justifyContent: 'center',
          borderRadius: 8,
          borderWidth: 1,
        } satisfies ViewStyle,
        tabChipText: {
          fontSize: font.small,
          fontWeight: '500',
        } satisfies TextStyle,
      };
    }, [theme, layout.compact]);

    return (
      <View style={styles.screen}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          <View style={styles.column}>
            {!activeRequest ? (
              <View style={styles.emptyCard}>
                <Icon name="ShieldCheck" size={28} color={theme.colors.foregroundMuted} />
                <Text style={styles.emptyTitle}>{t('screenEmptyTitle')}</Text>
              </View>
            ) : (
              <>
                {snap.requests.length > 1 ? (
                  <View style={styles.tabRow}>
                    {snap.requests.map((req, index) => {
                      const name = tabNames[index];
                      const duplicate = tabNames.indexOf(name) !== tabNames.lastIndexOf(name);
                      const active = req.requestId === activeRequest.requestId;
                      return (
                        <Pressable
                          key={req.requestId}
                          accessibilityRole="button"
                          accessibilityLabel={`${req.agentTitle || req.agentProvider} · ${req.displayPath}`}
                          accessibilityState={{ selected: active }}
                          onPress={() => setSelectedId(req.requestId)}
                          style={{
                            ...styles.tabChip,
                            backgroundColor: active ? theme.colors.surface1 : theme.colors.surface0,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              ...styles.tabChipText,
                              color: active
                                ? theme.colors.foreground
                                : theme.colors.foregroundMuted,
                            }}
                          >
                            {duplicate ? `${index + 1} · ${name}` : name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                <SecureWriteForm
                  key={activeRequest.requestId}
                  request={activeRequest}
                  store={store}
                  host={host}
                  theme={theme}
                  layout={layout}
                />
              </>
            )}
          </View>
        </ScrollView>
      </View>
    );
  };
}
