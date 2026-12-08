import { useRpc, useTranslation, type PluginTimelineItemProps } from '@getpaseo/plugin/client';
import { Icon, useToast } from '@getpaseo/plugin/client/ui';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import { listPendingRpc, rejectSecretRpc, type TimelineItemData } from '../shared/contracts';
import { messages } from './messages';
import { SecureWriteModalHost } from './modal';
import type { SecureWriteClientStore } from './store';

export function createTimelineCard(store: SecureWriteClientStore) {
  return function SecureWriteTimelineCard({
    agentId,
    item,
    theme,
    layout,
  }: PluginTimelineItemProps<TimelineItemData>) {
    const { t } = useTranslation(messages);
    const toast = useToast();
    const listPending = useRpc(listPendingRpc);
    const rejectSecret = useRpc(rejectSecretRpc);
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

    const [declining, setDeclining] = useState(false);
    const [opening, setOpening] = useState(false);

    const data = item.data;
    const liveRequest = snap.requests.find((r) => r.requestId === data.requestId);
    const isPending = data.status === 'pending' || Boolean(liveRequest);

    const styles = useMemo(() => {
      const c = theme.colors;
      const monoFont = layout.platform === 'ios' ? 'Menlo' : 'monospace';
      const borderColor = isPending ? c.accent : c.border;

      return {
        card: {
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderRadius: 10,
          backgroundColor: c.surface1,
          borderWidth: 1,
          borderColor,
          gap: 8,
        } satisfies ViewStyle,
        row: {
          flexDirection: layout.compact ? 'column' : 'row',
          alignItems: layout.compact ? 'stretch' : 'center',
          justifyContent: 'space-between',
          gap: layout.compact ? 10 : 8,
        } satisfies ViewStyle,
        infoGroup: {
          flexDirection: 'row',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 6,
          ...(layout.compact ? {} : { flex: 1 }),
          minWidth: 0,
        } satisfies ViewStyle,
        statusText: {
          fontSize: 12,
          fontWeight: '600',
          color:
            data.status === 'written' ? c.statusSuccess : isPending ? c.accent : c.foregroundMuted,
        } satisfies TextStyle,
        pathText: {
          color: c.foreground,
          fontSize: 12,
          fontFamily: monoFont,
          flexShrink: 1,
        } satisfies TextStyle,
        mutedText: {
          color: c.foregroundMuted,
          fontSize: 12,
          flexShrink: 1,
        } satisfies TextStyle,
        actions: {
          flexDirection: 'row',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: layout.compact ? 8 : 6,
          ...(layout.compact ? {} : { flexShrink: 0 }),
        } satisfies ViewStyle,
        primaryBtn: {
          paddingHorizontal: layout.compact ? 12 : 10,
          paddingVertical: layout.compact ? 8 : 6,
          minHeight: layout.compact ? 38 : 30,
          borderRadius: 7,
          backgroundColor: c.accent,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 5,
          ...(layout.compact ? { flex: 1 } : {}),
        } satisfies ViewStyle,
        primaryBtnText: {
          color: c.accentForeground,
          fontSize: 12,
          fontWeight: '600',
        } satisfies TextStyle,
        secondaryBtn: {
          paddingHorizontal: layout.compact ? 12 : 10,
          paddingVertical: layout.compact ? 8 : 6,
          minHeight: layout.compact ? 38 : 30,
          borderRadius: 7,
          backgroundColor: c.surface2,
          borderWidth: 1,
          borderColor: c.border,
          alignItems: 'center',
          justifyContent: 'center',
          ...(layout.compact ? { flex: 1 } : {}),
        } satisfies ViewStyle,
        secondaryBtnText: {
          color: c.foreground,
          fontSize: 12,
          fontWeight: '500',
        } satisfies TextStyle,
      };
    }, [theme, layout.compact, layout.platform, data.status, isPending]);

    const statusIcon =
      data.status === 'written' ? 'CheckCircle2' : isPending ? 'KeyRound' : 'XCircle';

    const statusColor =
      data.status === 'written'
        ? theme.colors.statusSuccess
        : isPending
          ? theme.colors.accent
          : theme.colors.foregroundMuted;

    const statusLabel =
      data.status === 'written'
        ? t('timelineWritten')
        : isPending
          ? t('timelinePending')
          : data.status === 'cancelled'
            ? t('timelineCancelled')
            : data.status === 'expired'
              ? t('timelineExpired')
              : t('timelineAborted');

    const keysDisplay = data.targetKeys.filter((k) => k !== '(file content)').join(', ');

    const handleOpenDialog = async () => {
      if (opening) return;
      if (liveRequest) {
        store.openModal(liveRequest.requestId);
        return;
      }
      setOpening(true);
      try {
        const res = await listPending({});
        store.applySnapshot(res.requests);
        const found = res.requests.find((r) => r.requestId === data.requestId);
        if (found) {
          store.openModal(found.requestId);
        }
      } catch {
        // Ignore transient errors.
      } finally {
        setOpening(false);
      }
    };

    const handleDecline = async () => {
      if (declining) return;
      setDeclining(true);
      try {
        await rejectSecret({ requestId: data.requestId });
        toast.show(t('toastDeclined'), { variant: 'info' });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Could not decline');
      } finally {
        setDeclining(false);
      }
    };

    return (
      <View style={styles.card}>
        <View style={styles.row}>
          <View style={styles.infoGroup}>
            <Icon name={statusIcon} size={14} color={statusColor} />
            <Text style={styles.statusText}>{statusLabel}</Text>
            <Text selectable style={styles.pathText}>
              {data.displayPath}
            </Text>
            {keysDisplay ? <Text style={styles.mutedText}>({keysDisplay})</Text> : null}
            {data.status === 'written' ? (
              <Text style={styles.mutedText}>· {t('timelineHiddenTag')}</Text>
            ) : null}
          </View>

          {isPending ? (
            <View style={styles.actions}>
              <Pressable
                accessibilityRole="button"
                disabled={opening || declining}
                onPress={() => void handleOpenDialog()}
                style={{ ...styles.primaryBtn, opacity: opening || declining ? 0.6 : 1 }}
              >
                <Icon name="KeyRound" size={12} color={theme.colors.accentForeground} />
                <Text style={styles.primaryBtnText}>{t('timelineOpenDialog')}</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                disabled={declining}
                onPress={() => void handleDecline()}
                style={{ ...styles.secondaryBtn, opacity: declining ? 0.6 : 1 }}
              >
                <Text style={styles.secondaryBtnText}>
                  {declining ? t('decliningButton') : t('declineButton')}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        <SecureWriteModalHost
          store={store}
          kind="timeline"
          agentId={agentId}
          theme={theme}
          layout={layout}
        />
      </View>
    );
  };
}
