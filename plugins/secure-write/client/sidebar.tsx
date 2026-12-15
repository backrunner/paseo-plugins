import { useTranslation, type PluginSidebarItemProps } from '@getpaseo/plugin/client';
import { SidebarRow } from '@getpaseo/plugin/client/ui';
import { useSyncExternalStore } from 'react';
import { messages } from './messages';
import { SecureWriteModalHost } from './modal';
import type { SecureWriteClientStore } from './store';

export function createSidebarItem(store: SecureWriteClientStore) {
  return function SecureWriteSidebarItem({
    theme,
    layout,
    host,
    openScreen,
  }: PluginSidebarItemProps) {
    const { t } = useTranslation(messages);
    const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const count = snap.requests.length;

    if (count === 0) {
      return (
        <SecureWriteModalHost
          store={store}
          kind="sidebar"
          host={host}
          theme={theme}
          layout={layout}
        />
      );
    }

    return (
      <>
        <SidebarRow
          icon="KeyRound"
          label={t('sidebarPending', { count })}
          active={snap.activeModalRequestId !== null}
          onPress={() => {
            const first = snap.requests[0];
            if (count > 1) openScreen({ screenId: 'prompt' });
            else if (first) store.openModal(first.requestId);
          }}
        />
        <SecureWriteModalHost
          store={store}
          kind="sidebar"
          host={host}
          theme={theme}
          layout={layout}
        />
      </>
    );
  };
}
