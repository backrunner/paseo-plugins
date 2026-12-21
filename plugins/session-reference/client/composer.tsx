import {
  useComposer,
  useRpc,
  useTranslation,
  useWorkspaces,
  type WorkspaceRef,
  type PluginComposer,
  type PluginComposerItemProps,
} from '@getpaseo/plugin/client';
import { Action, Modal, Combobox, useToast, type ComboboxItem } from '@getpaseo/plugin/client/ui';
import type { createWorkspaceLookup } from './workspace';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  listSessions,
  prepareSession,
  type SessionSummary,
  type WorkspaceContext,
} from '../shared/contracts';
import { SessionList } from './browser';
import { messages } from './messages';
import {
  compactTitle,
  attachedReferences,
  SOURCE_ID,
  presentSession,
  presentSummaryDescription,
  toAttachmentItem,
} from './presentation';

export const supportsBrowserModal = Boolean(Action && Modal?.Content);

interface SessionComboboxItem extends ComboboxItem {
  summary: SessionSummary;
}

const NOOP_TOAST = { show() {}, error() {} };
const useSafeToast = typeof useToast === 'function' ? useToast : () => NOOP_TOAST;

type ComposerProps = PluginComposerItemProps & {
  workspace: ReturnType<typeof createWorkspaceLookup>;
};

export function SessionReferenceComposerItem(props: ComposerProps) {
  const { host, workspace } = props;
  const composer = useComposer();
  useEffect(() => {
    if (host?.id) workspace.bindHost(host.id);
  }, [workspace, host?.id]);
  if (!supportsBrowserModal) return <QuickPicker {...props} composer={composer} />;
  if (
    composer.context === 'draft' &&
    props.layout.platform !== 'web' &&
    typeof useWorkspaces === 'function'
  ) {
    return <DraftAction {...props} composer={composer} />;
  }
  return <BrowserAction {...props} composer={composer} />;
}

type PickerProps = ComposerProps & { composer: PluginComposer; drafts?: readonly WorkspaceRef[] };

function DraftAction(props: PickerProps) {
  const drafts = useWorkspaces({ hosts: [props.host.id] });
  return <BrowserAction {...props} drafts={drafts} />;
}

function BrowserAction({ host, theme, layout, workspace, composer, drafts }: PickerProps) {
  const { t } = useTranslation(messages);
  const [context, setContext] = useState<WorkspaceContext | null>(null);
  const count = attachedReferences(composer.attachments).size;
  const close = () => setContext(null);

  return (
    <>
      <Action
        title={count ? t('attachedCount', { count }) : t('composerTitle')}
        icon="MessagesSquare"
        onPress={() => setContext(workspace.lookup(composer, drafts))}
      />
      {context && (
        <Modal
          title={t('picker')}
          open
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <Modal.Content
            scrollable={false}
            contentContainerStyle={{ padding: 0, gap: 0, flex: 1, minHeight: 0 }}
          >
            <SessionList
              host={host}
              theme={theme}
              layout={layout}
              context={context}
              targetComposer={composer}
              close={close}
            />
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}

function QuickPicker({ layout, workspace, composer }: PickerProps) {
  const list = useRpc(listSessions);
  const prepare = useRpc(prepareSession);
  const { t, locale } = useTranslation(messages);
  const toast = useSafeToast();

  const attachedByAgentId = useMemo(
    () => attachedReferences(composer.attachments),
    [composer.attachments],
  );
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
        recentMessages: true,
        ...workspace.lookup(composer),
        includeArchived: true,
        scope: 'all',
        limit: 25,
      });
      const now = Date.now();
      return response.items.map((summary) => {
        const isAttached = attachedByAgentId.has(summary.agentId);
        const title = compactTitle(
          summary.title || t('untitled'),
          layout?.compact ? 32 : 48,
          normalizedQuery,
        );
        return {
          id: summary.agentId,
          label: `${isAttached ? '✓ ' : ''}${title}`,
          description: presentSummaryDescription(summary, locale, now, normalizedQuery),
          summary,
        };
      });
    },
    [attachedByAgentId, composer, layout?.compact, list, locale, t, workspace],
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
