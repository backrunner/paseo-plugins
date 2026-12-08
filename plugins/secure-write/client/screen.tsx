import { useTranslation, type PluginScreenProps } from '@getpaseo/plugin/client';
import { Icon, ScrollView } from '@getpaseo/plugin/client/ui';
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import { messages } from './messages';
import { SecureWriteForm } from './modal';
import type { SecureWriteClientStore } from './store';

export function createPromptScreen(store: SecureWriteClientStore) {
  return function SecureWritePromptScreen({ theme, layout, params }: PluginScreenProps) {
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

    const styles = useMemo(() => {
      const c = theme.colors;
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
          maxWidth: 720,
          width: '100%',
          alignSelf: 'center',
        } satisfies ViewStyle,
        emptyCard: {
          padding: 24,
          borderRadius: 12,
          backgroundColor: c.surface1,
          borderWidth: 1,
          borderColor: c.border,
          alignItems: 'center',
          gap: 10,
        } satisfies ViewStyle,
        emptyTitle: {
          color: c.foreground,
          fontSize: 16,
          fontWeight: '600',
          textAlign: 'center',
        } satisfies TextStyle,
        emptyBody: {
          color: c.foregroundMuted,
          fontSize: 13,
          lineHeight: 20,
          textAlign: 'center',
        } satisfies TextStyle,
        tabRow: {
          flexDirection: 'row',
          flexWrap: 'wrap',
          gap: 8,
        } satisfies ViewStyle,
        tabChip: {
          paddingHorizontal: 10,
          paddingVertical: layout.compact ? 8 : 6,
          minHeight: layout.compact ? 36 : 30,
          maxWidth: '100%',
          justifyContent: 'center',
          borderRadius: 8,
          borderWidth: 1,
        } satisfies ViewStyle,
        tabChipText: {
          fontSize: 12,
          fontWeight: '600',
        } satisfies TextStyle,
        countLabel: {
          color: c.foregroundMuted,
          fontSize: 12,
          fontWeight: '600',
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
                <Text style={styles.emptyBody}>{t('screenEmptyBody')}</Text>
              </View>
            ) : (
              <>
                {snap.requests.length > 1 ? (
                  <View style={{ gap: 8 }}>
                    <Text style={styles.countLabel}>
                      {t('screenPendingCount', { count: snap.requests.length })}
                    </Text>
                    <View style={styles.tabRow}>
                      {snap.requests.map((req) => {
                        const active = req.requestId === activeRequest.requestId;
                        return (
                          <Pressable
                            key={req.requestId}
                            accessibilityRole="button"
                            onPress={() => setSelectedId(req.requestId)}
                            style={{
                              ...styles.tabChip,
                              backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            }}
                          >
                            <Text
                              numberOfLines={1}
                              style={{
                                ...styles.tabChipText,
                                color: active
                                  ? theme.colors.accentForeground
                                  : theme.colors.foreground,
                              }}
                            >
                              {req.displayPath}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                <SecureWriteForm
                  key={activeRequest.requestId}
                  request={activeRequest}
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
