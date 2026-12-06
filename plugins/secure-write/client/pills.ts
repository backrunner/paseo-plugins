import type { PluginText } from '@getpaseo/plugin';
import type { PluginButtonRegistration, PluginClientContext } from '@getpaseo/plugin/client';
import type { PendingRequest } from '../shared/contracts';
import { messages } from './messages';
import type { SecureWriteClientStore } from './store';

/**
 * Registers a composer pill on an agent ONLY while that agent has one or more
 * pending secure-write requests, so users can always reopen a dismissed modal.
 */
export function registerPendingPills(
  client: PluginClientContext,
  store: SecureWriteClientStore,
): () => void {
  const pills = new Map<
    string,
    {
      workspaceId: string;
      firstRequestId: string;
      registration: PluginButtonRegistration<PluginText>;
    }
  >();

  const removePill = (agentId: string) => {
    const existing = pills.get(agentId);
    if (!existing) return;
    existing.registration.remove();
    pills.delete(agentId);
  };

  const sync = () => {
    const byAgent = new Map<string, PendingRequest[]>();
    for (const req of store.getSnapshot().requests) {
      if (!req.workspaceId) continue;
      const list = byAgent.get(req.agentId) ?? [];
      list.push(req);
      byAgent.set(req.agentId, list);
    }

    for (const agentId of [...pills.keys()]) {
      if (!byAgent.has(agentId)) {
        removePill(agentId);
      }
    }

    for (const [agentId, list] of byAgent.entries()) {
      const first = list[0];
      const workspaceId = first.workspaceId!;
      const label =
        list.length > 1
          ? messages.message('pillMultiple', { count: list.length })
          : messages.message('pillSingle');

      const existing = pills.get(agentId);
      if (existing && existing.workspaceId === workspaceId) {
        existing.firstRequestId = first.requestId;
        existing.registration.update({
          title: label,
          label,
          visible: true,
        });
        continue;
      }

      removePill(agentId);
      try {
        const entry = {
          workspaceId,
          firstRequestId: first.requestId,
          registration: client.addComposerPill({
            id: 'secure-write',
            workspaceId,
            agentId,
            button: {
              title: label,
              label,
              icon: 'KeyRound',
              behavior: {
                kind: 'action',
                onPress() {
                  const target = pills.get(agentId)?.firstRequestId ?? first.requestId;
                  if (store.hasAvailableModalHost()) {
                    store.openModal(target);
                  } else {
                    client.openScreen({ screenId: 'prompt', params: { requestId: target } });
                  }
                },
              },
            },
          }),
        };
        pills.set(agentId, entry);
      } catch {
        // Ignore if host rejects a transient/archived agent pill.
      }
    }
  };

  const unsub = store.subscribe(sync);
  sync();

  return () => {
    unsub();
    for (const agentId of [...pills.keys()]) {
      removePill(agentId);
    }
  };
}
