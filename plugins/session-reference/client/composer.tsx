import {
  useComposer,
  useRpc,
  useTranslation,
  type PluginComposerItemProps,
} from '@getpaseo/plugin/client';
import { Combobox, useToast, type ComboboxItem } from '@getpaseo/plugin/client/ui';
import { useCallback, useMemo } from 'react';
import { listSessions, prepareSession, type SessionSummary } from '../shared/contracts';
import { messages } from './messages';
import {
  compactTitle,
  extractAttachedAgentId,
  presentSession,
  presentSummaryDescription,
  toAttachmentItem,
} from './presentation';

export const SOURCE_ID = 'sessions';

interface SessionComboboxItem extends ComboboxItem {
  summary: SessionSummary;
}

const NOOP_TOAST = { show() {}, error() {} };
const useSafeToast = typeof useToast === 'function' ? useToast : () => NOOP_TOAST;

export function SessionReferenceComposerItem(_props: PluginComposerItemProps) {
  const composer = useComposer();
  const list = useRpc(listSessions);
  const prepare = useRpc(prepareSession);
  const { t, locale } = useTranslation(messages);
  const toast = useSafeToast();

  const attachedByAgentId = useMemo(() => {
    const map = new Map<string, string>();
    const attachments = Array.isArray(composer.attachments) ? composer.attachments : [];
    for (const att of attachments) {
      if (!att || att.sourceId !== SOURCE_ID || !att.item) continue;
      const agentId = extractAttachedAgentId(att.item);
      if (agentId) map.set(agentId, att.item.id);
    }
    return map;
  }, [composer.attachments]);

  const attachedCount = attachedByAgentId.size;
  const value = useMemo<ComboboxItem | null>(() => {
    if (attachedCount === 0) return null;
    const keys = Array.from(attachedByAgentId.keys());
    const lastKey = keys[keys.length - 1] ?? 'selected';
    return {
      id: lastKey,
      label: t('attachedCount', { count: attachedCount }),
    };
  }, [attachedByAgentId, attachedCount, t]);

  const search = useCallback(
    async ({ query }: { query: string }): Promise<readonly SessionComboboxItem[]> => {
      const normalizedQuery = typeof query === 'string' ? query.trim().slice(0, 300) : '';
      const response = await list({
        query: normalizedQuery,
        includeArchived: true,
        scope: 'all',
        limit: 25,
      });
      const now = Date.now();
      return response.items.map((summary) => {
        const isAttached = attachedByAgentId.has(summary.agentId);
        const title = compactTitle(summary.title || t('untitled'), 34, normalizedQuery);
        return {
          id: summary.agentId,
          label: `${isAttached ? '✓ ' : ''}${summary.identifier} ${title}`,
          description: presentSummaryDescription(summary, locale, now),
          summary,
        };
      });
    },
    [attachedByAgentId, list, locale, t],
  );

  const handleSelect = useCallback(
    async ({ item }: { item: SessionComboboxItem }) => {
      const existingItemId = attachedByAgentId.get(item.id);
      if (existingItemId) {
        composer.removeAttachment({ sourceId: SOURCE_ID, itemId: existingItemId });
        toast.show(t('removedToast'));
        return;
      }
      const prepared = await prepare({ agentId: item.id });
      if (prepared.error === 'empty-history') {
        throw new Error(t('emptyHistoryError'));
      }
      if (prepared.error || !prepared.item) {
        throw new Error(t('historyUnavailable'));
      }
      const presented = toAttachmentItem(presentSession(prepared.item, locale));
      composer.addAttachment({ sourceId: SOURCE_ID, item: presented });
      toast.show(t('attachedToast'), { variant: 'success' });
      if (typeof composer.focus === 'function') {
        void Promise.resolve(composer.focus()).catch(() => {});
      }
    },
    [attachedByAgentId, composer, locale, prepare, t, toast],
  );

  return (
    <Combobox
      title={t('composerTitle')}
      icon="MessagesSquare"
      value={value}
      search={search}
      onSelect={handleSelect}
    />
  );
}
