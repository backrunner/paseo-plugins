import type { PluginClientContext } from '@getpaseo/plugin/client';
import { TIMELINE_KIND, timelineItemDataSchema } from './shared/contracts';
import { messages } from './client/messages';
import { registerPendingPills } from './client/pills';
import { createPromptScreen } from './client/screen';
import { createSettingsScreen } from './client/settings';
import { createSidebarItem } from './client/sidebar';
import { connectClientStore, SecureWriteClientStore } from './client/store';
import { createTimelineCard } from './client/timeline';

export default function contribute(client: PluginClientContext) {
  const store = new SecureWriteClientStore();
  const disconnectStore = connectClientStore(client, store);

  const removeScreen = client.addScreen({
    id: 'prompt',
    title: messages.message('screenTitle'),
    Component: createPromptScreen(store),
  });

  const removeSettings = client.addSettingsScreen({
    id: 'config',
    title: messages.message('settingsTitle'),
    icon: 'ShieldCheck',
    Component: createSettingsScreen(store),
  });

  const removeTimeline = client.addTimelineRenderer({
    kind: TIMELINE_KIND,
    version: 1,
    schema: timelineItemDataSchema,
    Component: createTimelineCard(store),
  });

  const removeSidebar = client.addSidebarFooterItem({
    id: 'pending-requests',
    title: messages.message('pluginTitle'),
    Component: createSidebarItem(store),
  });

  const removeCommand = client.addCommandCenterItem({
    id: 'open-pending',
    title: messages.message('commandOpenPending'),
    icon: 'KeyRound',
    context: 'global',
    keywords: ['secret', 'api key', 'password', 'env', 'secure write'],
    onSelect({ openScreen }) {
      const first = store.getSnapshot().requests[0];
      if (first) {
        openScreen({ screenId: 'prompt', params: { requestId: first.requestId } });
      } else {
        openScreen({ screenId: 'prompt' });
      }
    },
  });

  const removePills = registerPendingPills(client, store);

  const removeNotifications =
    typeof client.onNotificationOpen === 'function'
      ? client.onNotificationOpen(({ event, openScreen, navigation }) => {
          const requestId =
            typeof event.data?.requestId === 'string' ? event.data.requestId : undefined;
          const agentId = typeof event.data?.agentId === 'string' ? event.data.agentId : undefined;

          if (requestId) {
            store.openModal(requestId);
          }

          if (agentId && navigation?.openAgent) {
            navigation.openAgent({
              agentId,
              focusHost: true,
            });
          } else {
            openScreen({
              screenId: 'prompt',
              ...(requestId ? { params: { requestId } } : {}),
            });
          }
        })
      : () => {};

  return () => {
    removeNotifications();
    removePills();
    removeCommand();
    removeSidebar();
    removeTimeline();
    removeSettings();
    removeScreen();
    disconnectStore();
  };
}
