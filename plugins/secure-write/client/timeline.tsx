import { useRpc, useTranslation, type PluginTimelineItemProps } from '@getpaseo/plugin/client';
import { Icon, useToast } from '@getpaseo/plugin/client/ui';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { Pressable, Text, View, type TextStyle, type ViewStyle } from 'react-native';
import { listPendingRpc, rejectSecretRpc, type TimelineItemData } from '../shared/contracts';
import { typography } from './typography';
import { messages } from './messages';
import { SecureWriteModalHost } from './modal';
import type { SecureWriteClientStore } from './store';

export function createTimelineCard(store: SecureWriteClientStore) {
  return function SecureWriteTimelineCard({
    agentId,
    item,
    theme,
    host,
    layout,
  }: PluginTimelineItemProps<TimelineItemData>) {
    const { t } = useTranslation(messages);
    const toast = useToast();
    const listPending = useRpc(listPendingRpc);
    const rejectSecret = useRpc(rejectSecretRpc);
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

    const [declining, setDeclining] = useState(false);
    const [opening, setOpening] = useState(false);
    const [expanded, setExpanded] = useState(false);

    const data = item.data;
    const targets = data.targetKeys.filter((key) => key !== '(file content)');
    const liveRequest = snap.requests.find((r) => r.requestId === data.requestId);
    const isPending = data.status === 'pending' && (!snap.synced || Boolean(liveRequest));

    const styles = useMemo(() => {
      const c = theme.colors;
      const font = typography(theme);
      const monoFont = layout.platform === 'ios' ? 'Menlo' : 'monospace';
      const borderColor = c.border;

      return {
        card: {
          paddingHorizontal: 12,
          paddingVertical: isPending ? 10 : 7,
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
          fontSize: font.small,
          fontWeight: '600',
          color:
            data.status === 'written' ? c.statusSuccess : isPending ? c.accent : c.foregroundMuted,
        } satisfies TextStyle,
        pathText: {
          color: c.foreground,
          fontSize: font.small,
          fontFamily: monoFont,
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
          fontSize: font.small,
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
          fontSize: font.small,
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
              : data.status === 'pending'
                ? t('timelineEnded')
                : t('timelineAborted');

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
        if (found) store.openModal(found.requestId);
        else toast.show(t('requestEnded'), { variant: 'info' });
      } catch {
        toast.error(t('connectionError'));
      } finally {
        setOpening(false);
      }
    };

    const handleDecline = async () => {
      if (declining) return;
      setDeclining(true);
      try {
        const result = await rejectSecret({ requestId: data.requestId });
        if (result.status === 'busy') {
          toast.error(t('requestBusy'));
          return;
        }
        store.removeRequest(data.requestId);
        toast.show(t(result.ok ? 'toastDeclined' : 'requestEnded'), { variant: 'info' });
      } catch {
        toast.error(t('connectionError'));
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
            {targets.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('timelineTargets')}
                accessibilityState={{ expanded }}
                hitSlop={8}
                onPress={() => setExpanded(!expanded)}
              >
                <Icon
                  name={expanded ? 'ChevronUp' : 'ChevronDown'}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>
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

        {expanded && targets.length ? (
          <Text selectable style={{ ...styles.pathText, color: theme.colors.foregroundMuted }}>
            {targets.join(' · ')}
          </Text>
        ) : null}

        {isPending ? (
          <SecureWriteModalHost
            store={store}
            kind="timeline"
            agentId={agentId}
            host={host}
            theme={theme}
            layout={layout}
          />
        ) : null}
      </View>
    );
  };
}
