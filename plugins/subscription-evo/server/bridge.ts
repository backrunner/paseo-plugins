import { createHostClient } from '@getpaseo/client/node';
import { DaemonRpcError, type DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { readFileSync } from 'node:fs';
import { lstat, realpath, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentSnapshotPayload, UsageReportEntry } from '@getpaseo/protocol/messages';
import {
  classifyError,
  quotaReadingTime,
  remainingCapacity,
  type QuotaReport,
} from '../shared/policy';
import type { Launch } from '../shared/model';
import { LaunchNotStarted, type LaunchBridge } from './launches';
import { SubmissionRejected } from './rejection';

export type Agent = AgentSnapshotPayload;
export type DeliveryMode = 'idle' | 'at';
export interface AgentObservationHandlers {
  onSnapshot(agents: Agent[]): void;
  onUpsert(agent: Agent): void;
  onRemove(agentId: string): void;
}
export interface Bridge {
  readonly readerDisconnected?: boolean;
  probe?(): Promise<void>;
  snapshot(id: string): Promise<Agent>;
  usage(id: string, closedReportId?: string): Promise<QuotaReport[]>;
  cachedUsageList?(agentId?: string): Promise<UsageReportEntry[]>;
  observeAgents?(handlers: AgentObservationHandlers): () => void;
  hasMessage(id: string, messageId: string): Promise<boolean>;
  userMessageIds(id: string): Promise<{ latest: string[]; recent: string[] }>;
  send(
    id: string,
    text: string,
    messageId: string,
    expected: Agent,
    allowed: () => boolean,
    mode?: DeliveryMode,
  ): Promise<{ queued?: boolean } | void>;
  close(): Promise<void>;
}
export const providerKey = (a: Agent) => JSON.stringify([a.provider, a.model, a.persistence]);
export const idle = (a: Agent) =>
  !a.archivedAt &&
  !a.internal &&
  !a.providerUnavailable &&
  !a.activeTurn &&
  !a.pendingPermissions.length &&
  ['idle', 'error', 'closed'].includes(a.status);
export const fingerprint = (a: Agent) =>
  JSON.stringify([
    a.lastUserMessageAt,
    a.activeTurn,
    a.status,
    a.pendingPermissions.map((p) => p.id),
    a.archivedAt,
    providerKey(a),
  ]);
export const canSend = (expected: Agent, current: Agent, mode: DeliveryMode) =>
  !current.archivedAt &&
  !current.internal &&
  !current.providerUnavailable &&
  !current.pendingPermissions.length &&
  (mode === 'at'
    ? providerKey(expected) === providerKey(current)
    : idle(current) && fingerprint(expected) === fingerprint(current));
export class PreconditionChanged extends Error {}
export class QuotaLookupError extends Error {
  constructor(readonly reason: 'quota-session-unloaded' | 'quota-report-missing') {
    super(reason);
  }
}
/** Opening or checking the writer failed before the send RPC was called. */
export class SendNotStarted extends Error {}
/** The connected daemon explicitly rejected the send request (not a transport drop). */
export class SendRejected extends Error {}

export const connectionRetryDelay = (attempt: number) =>
  Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4));

// Paseo 0.22 publishes a private owner socket instead of a loopback credential.
// Never forward a leftover credential from an earlier daemon to this endpoint.
async function ownerAddress(path: string) {
  const unsafe = new Error('Unsafe local owner endpoint');
  if (typeof path !== 'string') throw unsafe;
  if (process.platform === 'win32') {
    if (!/^\\\\\.\\pipe\\paseo-owner-[0-9a-f]{32}$/.test(path)) throw unsafe;
    return 'pipe://' + path;
  }
  if (!isAbsolute(path) || !/^owner-[0-9a-f]{16}\.sock$/.test(basename(path))) throw unsafe;
  const [parent, socket] = await Promise.all([lstat(dirname(path)), lstat(path)]);
  const uid = process.getuid?.();
  if (
    !parent.isDirectory() ||
    parent.uid !== uid ||
    (parent.mode & 0o077) !== 0 ||
    !socket.isSocket() ||
    socket.uid !== uid ||
    (socket.mode & 0o077) !== 0
  )
    throw unsafe;
  return 'unix://' + path;
}

export async function inspectLocal(homeInput: string) {
  const home = await realpath(
    resolve(homeInput.replace(/^~(?=\/|$)/, homedir()) || join(homedir(), '.paseo')),
  );
  const lock = JSON.parse(await readFile(join(home, 'paseo.pid'), 'utf8')) as {
    listen?: string | null;
    ownerEndpoint?: string;
    serverId?: string | null;
  };
  const endpoint = lock.listen;
  // The supervisor publishes the endpoint only after the worker (including plugins) is ready.
  if (endpoint == null) throw new Error('Local daemon is not ready');
  if (lock.ownerEndpoint !== undefined)
    return { home, endpoint: await ownerAddress(lock.ownerEndpoint), serverId: lock.serverId };
  if (typeof endpoint !== 'string' || !/^(127\.0\.0\.1|\[::1\]):\d+$/.test(endpoint))
    throw new Error('Only the selected local daemon is supported');
  const info = await lstat(join(home, 'local-credential'));
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
  )
    throw new Error('Unsafe local credential file');
  return { home, endpoint, serverId: lock.serverId };
}
type ClientFactory = typeof createHostClient;
const permissionsByUse = {
  read: ['daemon.read', 'workspace.read'],
  write: ['daemon.read', 'workspace.read', 'workspace.write'],
  createWorkspace: ['daemon.read', 'workspace.read', 'workspace.write', 'workspace.manage'],
} as const;
async function connect(
  home: string,
  endpoint: string,
  expectedId: string | null,
  use: keyof typeof permissionsByUse,
  factory: ClientFactory,
) {
  const permissions = permissionsByUse[use];
  const ipc = endpoint.startsWith('unix://') || endpoint.startsWith('pipe://');
  const client = factory(endpoint, {
    clientId: `subscription-evo-${randomUUID()}`,
    clientType: 'cli',
    appVersion: '0.21.1', // Version of the bundled client, independent of the host release.
    sessionPermissions: [...permissions],
    localCredential: ipc
      ? undefined
      : () => {
          const lock = JSON.parse(readFileSync(join(home, 'paseo.pid'), 'utf8')) as {
            listen?: string;
          };
          if (lock.listen !== endpoint) throw new Error('Local daemon endpoint changed');
          const token = readFileSync(join(home, 'local-credential'), 'utf8').trim();
          if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid local credential');
          return token;
        },
    connectTimeoutMs: 5000,
    // A new supervisor endpoint or grant requires a fresh identity and permission check.
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
    const info = client.getLastServerInfoMessage();
    if (!info?.serverId || !info.version || (expectedId && info.serverId !== expectedId))
      throw new Error('Daemon identity mismatch');
    // Paseo enforces the manifest's version range when loading this plugin. Verify
    // the bound daemon and the delivery contract on every connection to it.
    if (info.features?.agentRequestReceipts !== true)
      throw new Error('Daemon does not advertise durable agent request receipts');
    if (
      !info.permissions ||
      info.permissions.length !== permissions.length ||
      permissions.some((p) => !info.permissions!.includes(p))
    )
      throw new Error('Daemon permission ceiling not confirmed');
    return { client, serverId: info.serverId };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}
export async function inspectBinding(homeInput: string, factory: ClientFactory = createHostClient) {
  const local = await inspectLocal(homeInput);
  const { client, serverId } = await connect(
    local.home,
    local.endpoint,
    local.serverId ?? null,
    'read',
    factory,
  );
  await client.close();
  return { home: local.home, serverId };
}
export class LocalBridge implements Bridge, LaunchBridge {
  private reader: DaemonClient | null = null;
  private openingReader: Promise<DaemonClient> | null = null;
  private readerRetryPending = false;
  private writers = new Set<DaemonClient>();
  private observerCleanups = new Set<() => void>();
  private usageSink: ((entries: UsageReportEntry[], agentId?: string) => void) | null = null;
  private agentPresenceSink:
    | ((event: { kind: 'upsert'; agent: Agent } | { kind: 'remove'; agentId: string }) => void)
    | null = null;
  private stopped = false;
  constructor(
    readonly home: string,
    readonly serverId: string,
    private readonly factory: ClientFactory = createHostClient,
  ) {}
  /** Keep the verified reader for the queue and telemetry instead of probing twice. */
  static async open(
    home: string,
    expectedId: string | null,
    factory: ClientFactory = createHostClient,
  ) {
    const local = await inspectLocal(home);
    // The persisted ID belongs to this home even while the supervisor is replacing
    // its worker. An explicit binding stays pinned to the ID the user verified.
    const serverId =
      expectedId ??
      (await readFile(join(local.home, 'server-id'), 'utf8')
        .then((id) => id.trim())
        .catch((error) => {
          // Paseo can run with an in-memory ID when persistence is unavailable.
          if (error.code === 'ENOENT') return local.serverId;
          throw error;
        }));
    if (typeof serverId !== 'string' || !serverId.trim())
      throw new Error('Local daemon identity is not ready');
    if (local.serverId && local.serverId !== serverId) throw new Error('Wrong daemon');
    const bridge = new LocalBridge(local.home, serverId, factory);
    const { client } = await connect(local.home, local.endpoint, serverId, 'read', factory);
    bridge.reader = client;
    return bridge;
  }
  setUsageSink(sink: ((entries: UsageReportEntry[], agentId?: string) => void) | null) {
    this.usageSink = sink;
  }
  setAgentPresenceSink(
    sink:
      | ((event: { kind: 'upsert'; agent: Agent } | { kind: 'remove'; agentId: string }) => void)
      | null,
  ) {
    this.agentPresenceSink = sink;
  }
  get readerDisconnected() {
    return (
      this.readerRetryPending ||
      (this.reader !== null && this.reader.getConnectionState().status !== 'connected')
    );
  }
  private async readClient() {
    if (this.stopped) throw new Error('Connection stopped');
    if (this.reader?.getConnectionState().status === 'connected') return this.reader;
    // Queue probes and cached usage reads share the observer's retry window.
    if (this.readerRetryPending && !this.openingReader) throw new Error('Reader is reconnecting');
    this.openingReader ??= this.openReader().finally(() => {
      this.openingReader = null;
    });
    return this.openingReader;
  }
  private async openReader() {
    await this.reader?.close().catch(() => {});
    const local = await inspectLocal(this.home);
    const { client } = await connect(
      local.home,
      local.endpoint,
      this.serverId,
      'read',
      this.factory,
    );
    if (this.stopped) {
      await client.close();
      throw new Error('Connection stopped');
    }
    this.reader = client;
    return client;
  }
  private async withReader<T>(fn: (client: DaemonClient) => Promise<T>): Promise<T> {
    const client = await this.readClient();
    try {
      return await fn(client);
    } catch (error) {
      if (
        !(error instanceof SubmissionRejected) &&
        !(error instanceof QuotaLookupError) &&
        !(
          error instanceof Error &&
          ['Agent unavailable', 'History is incomplete'].includes(error.message)
        )
      ) {
        if (this.reader === client) this.reader = null;
        await client.close().catch(() => {});
      }
      throw error;
    }
  }
  async probe() {
    await this.readClient();
  }
  async snapshot(id: string) {
    const result = await this.withReader((client) =>
      client.fetchAgent({ agentId: id, timeout: 5000 }),
    );
    if (!result || result.agent.id !== id) throw new Error('Agent unavailable');
    return result.agent;
  }
  async launchWorkspace(id: string) {
    return this.withReader(async (client) => {
      if (client.getLastServerInfoMessage()?.features?.creationLifecycle !== true)
        throw new SubmissionRejected('This host does not support scheduled conversation starts.');
      const workspace = await client.findWorkspace(id);
      const directory = workspace?.workspaceDirectory;
      if (
        !workspace ||
        !directory ||
        workspace.archivingAt ||
        workspace.background ||
        workspace.internal
      )
        return null;
      return { name: workspace.name, directory };
    });
  }
  async launchProject(id: string) {
    return this.withReader(async (client) => {
      if (client.getLastServerInfoMessage()?.features?.creationLifecycle !== true)
        throw new SubmissionRejected('This host does not support scheduled conversation starts.');
      const { projects } = await client.listProjects();
      const project = projects.find((entry) => entry.projectId === id);
      if (!project || !project.projectRootPath) return null;
      return {
        name: project.projectDisplayName,
        rootPath: project.projectRootPath,
        kind: project.projectKind,
      };
    });
  }
  async createScheduledAgent(launch: Launch, allowed: () => boolean) {
    if (launch.serverId !== this.serverId) throw new LaunchNotStarted('workspace');
    const client = await this.openWriter(launch.newWorkspace ? 'createWorkspace' : 'write').catch(
      () => {
        throw new LaunchNotStarted('connection');
      },
    );
    try {
      const features = client.getLastServerInfoMessage()?.features;
      // The SDK's legacy creation path can drop the idempotency key for an initial prompt.
      if (features?.creationLifecycle !== true) throw new LaunchNotStarted('connection');
      const supportsMetadata = features?.entityMetadata === true;
      const { provider, model, mode, thinking, options, metadata: agentMetadata } = launch.config;
      const hasAgentMetadata =
        supportsMetadata && agentMetadata && Object.keys(agentMetadata).length > 0;

      if (launch.newWorkspace) {
        const target = launch.newWorkspace;
        let projects;
        try {
          projects = (await client.listProjects()).projects;
        } catch {
          throw new LaunchNotStarted('connection');
        }
        const project = projects.find((entry) => entry.projectId === target.projectId);
        if (
          !project ||
          project.projectRootPath !== target.rootPath ||
          (target.isolation === 'worktree' && project.projectKind !== 'git')
        )
          throw new LaunchNotStarted('workspace');
        if (this.stopped || !allowed()) throw new LaunchNotStarted('connection');
        const hasWorkspaceMetadata = supportsMetadata && Object.keys(target.metadata).length > 0;
        const source =
          target.isolation === 'worktree'
            ? target.baseRef?.type === 'change-request'
              ? {
                  kind: 'worktree' as const,
                  cwd: target.rootPath,
                  projectId: target.projectId,
                  action: 'checkout' as const,
                  checkoutSource: {
                    kind: 'change_request' as const,
                    number: target.baseRef.number,
                  },
                }
              : {
                  kind: 'worktree' as const,
                  cwd: target.rootPath,
                  projectId: target.projectId,
                  action: 'branch-off' as const,
                  ...(target.baseRef?.type === 'branch' ? { refName: target.baseRef.name } : {}),
                  ...(target.branch ? { branchName: target.branch } : {}),
                }
            : {
                kind: 'directory' as const,
                path: target.rootPath,
                projectId: target.projectId,
              };
        const created = await client.createWorkspace({
          workspaceId: launch.workspaceId,
          idempotencyKey: launch.id,
          ...(hasWorkspaceMetadata ? { metadata: target.metadata } : {}),
          source,
          agent: {
            agentId: launch.agentId,
            clientMessageId: launch.id,
            initialPrompt: launch.text,
            ...(hasAgentMetadata ? { metadata: agentMetadata } : {}),
            config: {
              cwd: target.rootPath,
              provider,
              model: model ?? undefined,
              modeId: mode ?? undefined,
              thinkingOptionId: thinking ?? undefined,
              providerOptions: options,
            },
          },
        });
        if (created.error || !created.workspace || !created.agent) {
          throw new Error(created.error ?? 'Scheduled workspace creation failed');
        }
        if (created.workspace.id !== launch.workspaceId || created.agent.id !== launch.agentId) {
          throw new Error('Unexpected scheduled workspace or agent identity');
        }
        return;
      }

      let workspace;
      try {
        workspace = await client.findWorkspace(launch.workspaceId);
      } catch {
        throw new LaunchNotStarted('connection');
      }
      if (
        !workspace ||
        workspace.workspaceDirectory !== launch.directory ||
        workspace.archivingAt ||
        workspace.background ||
        workspace.internal
      )
        throw new LaunchNotStarted('workspace');
      if (this.stopped || !allowed()) throw new LaunchNotStarted('connection');
      // The SDK's provider/model shorthand requires an explicit model. The daemon
      // accepts an omitted model and resolves the provider's default at launch.
      const agent = await client.createAgent({
        workspaceId: launch.workspaceId,
        idempotencyKey: launch.id,
        agentId: launch.agentId,
        clientMessageId: launch.id,
        initialPrompt: launch.text,
        ...(hasAgentMetadata ? { metadata: agentMetadata } : {}),
        config: {
          cwd: launch.directory,
          provider,
          model: model ?? undefined,
          modeId: mode ?? undefined,
          thinkingOptionId: thinking ?? undefined,
          providerOptions: options,
        },
      });
      if (agent.id !== launch.agentId) throw new Error('Unexpected scheduled agent identity');
    } catch (error) {
      // Only a refusal of the create RPC itself proves that this attempt did not start.
      if (
        error instanceof DaemonRpcError &&
        (error.code === 'access_denied' || error.code === 'permission_denied') &&
        error.requestType ===
          (launch.newWorkspace ? 'workspace.create.request' : 'agent.create.request')
      )
        throw new LaunchNotStarted('permission');
      throw error;
    } finally {
      this.writers.delete(client);
      await client.close().catch(() => {});
    }
  }
  private async openWriter(use: 'write' | 'createWorkspace') {
    if (this.stopped) throw new Error('Connection stopped');
    const local = await inspectLocal(this.home);
    const { client } = await connect(local.home, local.endpoint, this.serverId, use, this.factory);
    if (this.stopped) {
      await client.close();
      throw new Error('Connection stopped');
    }
    this.writers.add(client);
    return client;
  }
  async confirmScheduledAgent(launch: Launch) {
    if (launch.serverId !== this.serverId) return false;
    const result = await this.withReader((client) =>
      client.fetchAgent({ agentId: launch.agentId, timeout: 5000 }),
    );
    return (
      result?.agent.workspaceId === launch.workspaceId &&
      (await this.hasMessage(launch.agentId, launch.id))
    );
  }
  /**
   * Checks Paseo's own daemon entity store (`fetchAgent` / `fetchWorkspace`) over the read-only
   * IPC connection—never reading or scanning any provider session/transcript files on disk.
   * Fails open (omits unresolved IDs) on any transport or RPC error.
   */
  async conversationArchivedState(
    items: readonly { agentId: string; workspaceId: string }[],
  ): Promise<ReadonlyMap<string, boolean>> {
    const resolved = new Map<string, boolean>();
    if (!items.length || this.readerDisconnected) return resolved;
    try {
      await this.withReader(async (client) => {
        // History refreshes share the scheduler's reader. Keep the whole scan
        // within one polling interval and isolate errors to the affected IDs.
        const deadline = Date.now() + 1_500;
        const remaining = () => Math.max(1, deadline - Date.now());
        const workspaceActive = new Map<string, Promise<boolean>>();
        const isWorkspaceActive = (wsId: string): Promise<boolean> => {
          let pending = workspaceActive.get(wsId);
          if (!pending) {
            pending = client
              .fetchWorkspace(wsId, { timeout: remaining() })
              .then((ws) => Boolean(ws && !ws.archivingAt));
            workspaceActive.set(wsId, pending);
          }
          return pending;
        };
        const concurrency = 5;
        for (let offset = 0; offset < items.length; offset += concurrency) {
          if (this.stopped || Date.now() >= deadline) break;
          const slice = items.slice(offset, offset + concurrency);
          await Promise.allSettled(
            slice.map(async ({ agentId, workspaceId }) => {
              const fetched = await client.fetchAgent({ agentId, timeout: remaining() });
              if (!fetched) {
                resolved.set(agentId, true);
                return;
              }
              if (fetched.agent.id !== agentId) return;
              if (fetched.agent.archivedAt) {
                resolved.set(agentId, true);
                return;
              }
              const wsId = fetched.agent.workspaceId || workspaceId;
              if (wsId && !(await isWorkspaceActive(wsId))) {
                resolved.set(agentId, true);
                return;
              }
              resolved.set(agentId, false);
            }),
          );
        }
      });
    } catch {
      // Fail-open: never hide conversations when the host reader is unavailable.
    }
    return resolved;
  }
  async usage(id: string, closedReportId?: string): Promise<QuotaReport[]> {
    const { reports } = await this.withReader(async (client) => {
      try {
        return await client.listUsageReports({ agentId: id, forceRefresh: true });
      } catch (error) {
        // Paseo can read a stored conversation after unloading its usage session.
        // Only the exact report previously bound to this job can stand in for it.
        if (!(error instanceof Error) || error.message !== `Unknown agent: ${id}`) throw error;
        if (!closedReportId?.trim()) throw new QuotaLookupError('quota-session-unloaded');
        const result = await client.listUsageReports({
          reportIds: [closedReportId],
          forceRefresh: true,
        });
        if (result.reports.length !== 1 || result.reports[0].id !== closedReportId)
          throw new QuotaLookupError('quota-report-missing');
        return result;
      }
    });
    this.usageSink?.(reports, id);
    return reports.map((entry) => ({
      id: entry.id,
      fetchedAt: quotaReadingTime(
        entry.fetchedAt,
        entry.report.status === 'available' ? entry.report.observedAt : undefined,
      ),
      available: entry.report.status === 'available',
      problem: reportProblem(entry),
      windows:
        entry.report.status === 'available'
          ? entry.report.windows.map((w) => ({
              id: w.id,
              remaining: remainingCapacity(w),
            }))
          : [],
    }));
  }
  async cachedUsageList(agentId?: string): Promise<UsageReportEntry[]> {
    const { reports } = await this.withReader((client) =>
      client.listUsageReports({ ...(agentId ? { agentId } : {}), forceRefresh: false }),
    );
    return reports;
  }
  observeAgents(handlers: AgentObservationHandlers): () => void {
    let active = true;
    let unsub: (() => void) | null = null;
    let unsubUsage: (() => void) | null = null;
    let unsubRawUsage: (() => void) | null = null;
    let stopStatus: (() => void) | null = null;
    let releaseSub: (() => Promise<void>) | null = null;
    let releaseUsageSub: (() => Promise<void>) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;

    const detach = () => {
      stopStatus?.();
      stopStatus = null;
      unsub?.();
      unsub = null;
      unsubUsage?.();
      unsubUsage = null;
      unsubRawUsage?.();
      unsubRawUsage = null;
      const r = releaseSub;
      releaseSub = null;
      if (r) void r().catch(() => {});
      const ru = releaseUsageSub;
      releaseUsageSub = null;
      if (ru) void ru().catch(() => {});
    };

    const scheduleReconnect = () => {
      if (!active || this.stopped || retryTimer) return;
      detach();
      const delay = connectionRetryDelay(retryAttempt++);
      this.readerRetryPending = this.reader?.getConnectionState().status !== 'connected';
      retryTimer = setTimeout(() => {
        retryTimer = null;
        this.readerRetryPending = false;
        void attach();
      }, delay);
      retryTimer.unref?.();
    };

    const attach = async () => {
      if (!active || this.stopped) return;
      detach();
      try {
        const client = await this.readClient();
        if (!active || this.stopped) return;
        // Paseo drops subscription snapshots on transport loss without emitting
        // a subscription error. Reopen and verify the reader even on an idle queue.
        if (client.getConnectionState().status !== 'connected') return scheduleReconnect();
        stopStatus = client.subscribeConnectionStatus(({ status }) => {
          if (status === 'disconnected' || status === 'disposed') scheduleReconnect();
        });
        const sub = client.observeAgents();
        releaseSub = () => sub.release?.() ?? Promise.resolve();
        unsub = sub.subscribe({
          snapshot: ({ entries }) => {
            if (!active || this.stopped) return;
            retryAttempt = 0;
            const agents = entries.map((e) => e.agent);
            for (const agent of agents) {
              this.agentPresenceSink?.({ kind: 'upsert', agent });
            }
            handlers.onSnapshot(agents);
          },
          update: (event) => {
            if (!active || this.stopped || event.type !== 'agent_update') return;
            if (event.payload.kind === 'upsert') {
              this.agentPresenceSink?.({ kind: 'upsert', agent: event.payload.agent });
              handlers.onUpsert(event.payload.agent);
            } else {
              this.agentPresenceSink?.({ kind: 'remove', agentId: event.payload.agentId });
              handlers.onRemove(event.payload.agentId);
            }
          },
          error: scheduleReconnect,
        });
        if (
          client.getLastServerInfoMessage()?.features?.usageReportUpdates === true &&
          typeof client.observeEvents === 'function' &&
          typeof client.subscribeRawMessages === 'function'
        ) {
          const usageSub = client.observeEvents(['status.usage_report_changed']);
          releaseUsageSub = () => usageSub.release?.() ?? Promise.resolve();
          unsubUsage = usageSub.subscribe({
            snapshot: () => {},
            update: () => {},
            error: () => {},
          });
          unsubRawUsage = client.subscribeRawMessages((message) => {
            if (!active || this.stopped || message.type !== 'status') return;
            const payload = message.payload;
            if (
              payload &&
              typeof payload === 'object' &&
              'status' in payload &&
              payload.status === 'usage_report_changed' &&
              'report' in payload &&
              payload.report
            ) {
              this.usageSink?.([payload.report as UsageReportEntry]);
            }
          });
        }
      } catch {
        scheduleReconnect();
      }
    };

    void attach();

    const stop = () => {
      active = false;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
        this.readerRetryPending = false;
      }
      detach();
      this.observerCleanups.delete(stop);
    };
    this.observerCleanups.add(stop);
    return stop;
  }
  private async history(id: string) {
    const page = await this.withReader((client) =>
      client.fetchAgentTimeline(id, {
        direction: 'tail',
        limit: 100,
        wholeTurns: true,
        timeout: 5000,
      }),
    );
    if (page.error || page.gap || page.staleCursor) throw new Error('History is incomplete');
    return page.entries;
  }
  async hasMessage(id: string, messageId: string) {
    return (await this.userMessageIds(id)).recent.includes(messageId);
  }
  async userMessageIds(id: string) {
    const recent: string[] = [];
    let latest: string[] = [];
    for (const { item } of await this.history(id)) {
      if (item.type !== 'user_message') continue;
      latest = [item.messageId, item.clientMessageId].filter((value): value is string =>
        Boolean(value),
      );
      recent.push(...latest);
    }
    return { latest, recent };
  }
  async send(
    id: string,
    text: string,
    messageId: string,
    expected: Agent,
    allowed: () => boolean,
    mode: DeliveryMode = 'idle',
  ) {
    const client = await this.openWriter('write').catch((cause) => {
      throw new SendNotStarted('Writer unavailable', { cause });
    });
    try {
      const current = await client.fetchAgent({ agentId: id, timeout: 5000 }).catch((cause) => {
        throw new SendNotStarted('Unable to verify the recipient', { cause });
      });
      if (
        this.stopped ||
        !allowed() ||
        !current ||
        expected.id !== id ||
        current.agent.id !== id ||
        !canSend(expected, current.agent, mode)
      )
        throw new PreconditionChanged('Delivery precondition changed');
      // Timed messages steer an active turn immediately. Idle-only delivery still has a race
      // with other clients because Paseo offers no atomic idle-only send.
      let receipt;
      try {
        receipt = await client.sendAgentMessage(id, text, {
          messageId,
          activeTurnBehavior: 'steer',
        });
      } catch (error) {
        if (
          client.getConnectionState().status === 'connected' &&
          error instanceof Error &&
          !/timeout|timed out|closed|disconnect|abort|socket|network|econn/i.test(error.message)
        ) {
          throw new SendRejected(error.message, { cause: error });
        }
        throw error;
      }
      return { queued: receipt?.deliveryStatus === 'queued' };
    } finally {
      this.writers.delete(client);
      await client.close().catch(() => {});
    }
  }
  async close() {
    this.stopped = true;
    this.usageSink = null;
    this.agentPresenceSink = null;
    for (const stop of [...this.observerCleanups]) stop();
    this.observerCleanups.clear();
    await Promise.allSettled([
      this.openingReader,
      this.reader?.close(),
      ...[...this.writers].map((c) => c.close()),
    ]);
  }
}

function reportProblem(entry: UsageReportEntry): 'auth' | 'unavailable' | undefined {
  if (entry.report.status === 'unavailable') {
    const { problem } = entry.report;
    return problem.kind === 'expired' ||
      (problem.kind === 'rejected' && [401, 403].includes(problem.status))
      ? 'auth'
      : 'unavailable';
  }
  if (entry.report.status === 'error') {
    return classifyError(entry.report.error) === 'auth' ? 'auth' : 'unavailable';
  }
  return undefined;
}
