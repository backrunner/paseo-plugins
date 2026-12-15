import { settingsRpc } from '@getpaseo/plugin';
import type { PluginClientContext, PluginSubscriptionHandle } from '@getpaseo/plugin/client';
import {
  DEFAULT_CONFIG,
  listPendingRpc,
  pendingWatch,
  type PendingRequest,
} from '../shared/contracts';

export type ModalHostKind = 'timeline' | 'sidebar' | 'screen';

interface RegisteredModalHost {
  id: string;
  kind: ModalHostKind;
  agentId?: string;
  order: number;
}

export interface ClientStoreSnapshot {
  requests: readonly PendingRequest[];
  activeModalRequestId: string | null;
  autoPopup: boolean;
  winningHostId: string | null;
  revision: number;
  synced: boolean;
}

export class SecureWriteClientStore {
  private requests: PendingRequest[] = [];
  private activeModalRequestId: string | null = null;
  private autoPopup = DEFAULT_CONFIG.autoPopup;
  private readonly seenIds = new Set<string>();
  private readonly dismissedIds = new Set<string>();
  private readonly hosts = new Map<string, RegisteredModalHost>();
  private readonly listeners = new Set<() => void>();
  private hostSeq = 0;
  private revision = 0;
  private synced = false;
  private snapshot: ClientStoreSnapshot;

  constructor() {
    this.snapshot = this.buildSnapshot();
  }

  private computeWinningHostId(): string | null {
    if (!this.activeModalRequestId) return null;
    const req = this.requests.find((r) => r.requestId === this.activeModalRequestId);
    if (!req) return null;

    // If the dedicated full-page Prompt screen is mounted, do not stack a Modal over it.
    for (const host of this.hosts.values()) {
      if (host.kind === 'screen') return null;
    }

    // Keep a mounted form in place when another timeline row arrives mid-entry.
    const mounted = this.snapshot?.winningHostId;
    if (
      mounted &&
      this.snapshot.activeModalRequestId === req.requestId &&
      this.hosts.has(mounted)
    ) {
      return mounted;
    }

    let bestTimelineMatch: RegisteredModalHost | null = null;
    let bestSidebar: RegisteredModalHost | null = null;
    let bestAnyTimeline: RegisteredModalHost | null = null;

    for (const host of this.hosts.values()) {
      if (host.kind === 'timeline' && host.agentId === req.agentId) {
        if (!bestTimelineMatch || host.order > bestTimelineMatch.order) {
          bestTimelineMatch = host;
        }
      } else if (host.kind === 'sidebar') {
        if (!bestSidebar || host.order > bestSidebar.order) {
          bestSidebar = host;
        }
      } else if (host.kind === 'timeline') {
        if (!bestAnyTimeline || host.order > bestAnyTimeline.order) {
          bestAnyTimeline = host;
        }
      }
    }

    return (bestTimelineMatch ?? bestSidebar ?? bestAnyTimeline)?.id ?? null;
  }

  private buildSnapshot(): ClientStoreSnapshot {
    return {
      requests: this.requests,
      activeModalRequestId: this.activeModalRequestId,
      autoPopup: this.autoPopup,
      winningHostId: this.computeWinningHostId(),
      revision: this.revision,
      synced: this.synced,
    };
  }

  private emit(): void {
    this.revision++;
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors.
      }
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ClientStoreSnapshot => this.snapshot;

  getRequest(requestId: string): PendingRequest | undefined {
    return this.requests.find((r) => r.requestId === requestId);
  }

  setAutoPopup(enabled: boolean): void {
    if (this.autoPopup === enabled) return;
    this.autoPopup = enabled;
    this.emit();
  }

  allocateHostId(kind: ModalHostKind): string {
    return `${kind}:${++this.hostSeq}`;
  }

  registerHost(kind: ModalHostKind, agentId?: string, existingId?: string): () => void {
    const id = existingId ?? this.allocateHostId(kind);
    this.hosts.set(id, { id, kind, agentId, order: ++this.hostSeq });
    this.emit();
    return () => {
      if (this.hosts.delete(id)) {
        this.emit();
      }
    };
  }

  hasAvailableModalHost(): boolean {
    for (const host of this.hosts.values()) {
      if (host.kind === 'timeline' || host.kind === 'sidebar') return true;
    }
    return false;
  }

  isWinningHost(hostId: string): boolean {
    return this.snapshot.winningHostId === hostId;
  }

  removeRequest(requestId: string): void {
    if (this.getRequest(requestId)) {
      this.applySnapshot(this.requests.filter((r) => r.requestId !== requestId));
    }
  }

  applySnapshot(nextRequests: readonly PendingRequest[]): void {
    this.synced = true;
    const liveIds = new Set(nextRequests.map((r) => r.requestId));

    // Prune dismissed/seen entries for resolved requests to avoid unbounded growth.
    for (const id of [...this.dismissedIds]) {
      if (!liveIds.has(id)) this.dismissedIds.delete(id);
    }
    for (const id of [...this.seenIds]) {
      if (!liveIds.has(id)) this.seenIds.delete(id);
    }

    const newlyArrived: PendingRequest[] = [];
    for (const req of nextRequests) {
      if (!this.seenIds.has(req.requestId)) {
        this.seenIds.add(req.requestId);
        newlyArrived.push(req);
      }
    }

    this.requests = [...nextRequests];

    if (this.activeModalRequestId && !liveIds.has(this.activeModalRequestId)) {
      // Current modal request finished; advance to next undismissed pending request if any.
      const nextUndismissed = this.requests.find((r) => !this.dismissedIds.has(r.requestId));
      this.activeModalRequestId = this.autoPopup ? (nextUndismissed?.requestId ?? null) : null;
    } else if (!this.activeModalRequestId && this.autoPopup && newlyArrived.length > 0) {
      const candidate = newlyArrived.find((r) => !this.dismissedIds.has(r.requestId));
      if (candidate) {
        this.activeModalRequestId = candidate.requestId;
      }
    }

    this.emit();
  }

  openModal(requestId: string): void {
    this.dismissedIds.delete(requestId);
    this.seenIds.add(requestId);
    this.activeModalRequestId = requestId;
    this.emit();
  }

  dismissModal(requestId?: string): void {
    const id = requestId ?? this.activeModalRequestId;
    if (id) {
      this.dismissedIds.add(id);
    }
    if (!requestId || this.activeModalRequestId === requestId) {
      this.activeModalRequestId = null;
    }
    this.emit();
  }

  clear(): void {
    this.synced = false;
    this.requests = [];
    this.activeModalRequestId = null;
    this.seenIds.clear();
    this.dismissedIds.clear();
    this.hosts.clear();
    this.emit();
  }
}

export function connectClientStore(
  client: PluginClientContext,
  store: SecureWriteClientStore,
): () => void {
  const lifetime = new AbortController();
  let subHandle: PluginSubscriptionHandle | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let attempt = 0;

  const syncSettings = async () => {
    try {
      const result = await client.rpc(settingsRpc('config').read, {});
      if (lifetime.signal.aborted) return;
      if (result.status === 'ready' && result.values && typeof result.values === 'object') {
        const autoPopup = (result.values as Record<string, unknown>).autoPopup;
        if (typeof autoPopup === 'boolean') {
          store.setAutoPopup(autoPopup);
        }
      }
    } catch {
      // Keep default autoPopup if settings read is unavailable.
    }
  };

  const syncList = async () => {
    try {
      const result = await client.rpc(listPendingRpc, {});
      if (!lifetime.signal.aborted) {
        store.applySnapshot(result.requests);
      }
    } catch {
      // Ignore transient host disconnects.
    }
  };

  const teardownSub = () => {
    const handle = subHandle;
    subHandle = undefined;
    if (handle) {
      try {
        handle();
      } catch {
        // Ignore teardown errors.
      }
    }
  };

  const scheduleReconnect = () => {
    if (lifetime.signal.aborted || reconnectTimer) return;
    attempt++;
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connectSubscription();
    }, delay);
    (reconnectTimer as { unref?: () => void }).unref?.();
  };

  const connectSubscription = () => {
    if (lifetime.signal.aborted) return;
    teardownSub();

    if (typeof client.subscribe !== 'function') {
      void syncList();
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          void syncList();
        }, 2500);
        (pollTimer as { unref?: () => void }).unref?.();
      }
      return;
    }

    try {
      const handle = client.subscribe(
        pendingWatch,
        {},
        (event) => {
          if (lifetime.signal.aborted) return;
          attempt = 0;
          store.applySnapshot(event.requests);
        },
        {
          signal: lifetime.signal,
          onClosed: () => {
            if (lifetime.signal.aborted) return;
            subHandle = undefined;
            scheduleReconnect();
          },
        },
      );
      subHandle = handle;
      void handle.ready
        .then(() => {
          attempt = 0;
        })
        .catch(() => {
          if (lifetime.signal.aborted) return;
          subHandle = undefined;
          void syncList();
          scheduleReconnect();
        });
    } catch {
      void syncList();
      scheduleReconnect();
    }
  };

  void syncSettings().then(connectSubscription);

  return () => {
    lifetime.abort();
    clearTimeout(reconnectTimer);
    if (pollTimer) clearInterval(pollTimer);
    teardownSub();
    store.clear();
  };
}
