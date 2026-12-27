import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { launchEdit, launchHistory } from '../shared/contracts';
import {
  LaunchSummary,
  launchRetriesStopped,
  MAX_RECOVERY_ATTEMPTS,
  type Launch,
  type LaunchInput,
  type State,
} from '../shared/model';
import type { Store } from './store';
import { SubmissionRejected } from './rejection';
import type { Notifier } from './usage';

type Create = z.output<typeof LaunchInput>;
type Edit = z.output<typeof launchEdit.input>;
type HistoryAction = z.output<typeof launchHistory.input>;
type Workspace = { name: string; directory: string };
type Project = { name: string; rootPath: string; kind: 'git' | 'non_git' | 'directory' };
type Problem = Exclude<Launch['problem'], null>;
const ARCHIVE_CACHE_ACTIVE_TTL_MS = 30_000;
const ARCHIVE_CACHE_ARCHIVED_TTL_MS = 60_000;
const MAX_SCHEDULE_DELAY_MS = 365 * 86_400_000;

function requestKey(requestId: string) {
  return createHash('sha256').update(requestId).digest('hex');
}

function newWorkspaceId() {
  return `wks_${randomBytes(8).toString('hex')}`;
}

export class LaunchNotStarted extends Error {
  constructor(readonly problem: Exclude<Problem, 'unconfirmed'>) {
    super(problem);
  }
}

export interface LaunchBridge {
  readonly serverId: string;
  launchWorkspace(id: string): Promise<Workspace | null>;
  launchProject?(id: string): Promise<Project | null>;
  createScheduledAgent(launch: Launch, allowed: () => boolean): Promise<void>;
  confirmScheduledAgent(launch: Launch): Promise<boolean>;
  conversationArchivedState?(
    items: readonly { agentId: string; workspaceId: string }[],
  ): Promise<ReadonlyMap<string, boolean>>;
}

export class LaunchQueue {
  private stopped = false;
  private running: Promise<void> | null = null;
  private nextCheckAt = new Map<string, number>();
  private notifiedUnknown = new Set<string>();
  private sessionArchiveCache = new Map<string, { archived?: boolean; checkedAt: number }>();
  private archiveRefresh: Promise<void> | null = null;
  private pendingArchiveChecks = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly bridge: LaunchBridge,
    private readonly now: () => number,
    private readonly notifier?: Notifier,
    private readonly onConnectionIssue?: () => void,
  ) {}

  onReconnected() {
    this.pendingArchiveChecks.clear();
    this.sessionArchiveCache.clear();
    for (const launch of this.store.state.launches) {
      if (
        (launch.status === 'scheduled' && launch.problem === 'connection') ||
        launch.status === 'unknown'
      ) {
        this.nextCheckAt.delete(launch.id);
      }
    }
  }

  stop() {
    this.stopped = true;
    return this.running;
  }

  private requireOpen() {
    if (this.stopped || this.store.fault) throw new Error(this.store.fault ?? 'Scheduler stopped');
  }

  private validateTime(at: number) {
    const now = this.now();
    if (at <= now || at > now + MAX_SCHEDULE_DELAY_MS)
      throw new SubmissionRejected('Choose a future time within one year');
  }

  markAgentArchived(agentId: string) {
    this.recordAgentPresence(agentId, true);
  }

  markWorkspaceArchived(workspaceId: string) {
    const at = this.now();
    for (const launch of this.store.state.launches) {
      if (
        launch.status === 'started' &&
        launch.serverId === this.bridge.serverId &&
        launch.workspaceId === workspaceId
      ) {
        this.pendingArchiveChecks.delete(launch.agentId);
        this.sessionArchiveCache.set(launch.agentId, { archived: true, checkedAt: at });
      }
    }
  }

  markAgentActive(agentId: string) {
    this.recordAgentPresence(agentId, false);
  }

  private recordAgentPresence(agentId: string, archived: boolean) {
    // The host stream covers every conversation, including those unrelated to Evo.
    if (
      !this.store.state.launches.some(
        (item) =>
          item.agentId === agentId &&
          item.status === 'started' &&
          item.serverId === this.bridge.serverId,
      )
    )
      return;
    this.pendingArchiveChecks.delete(agentId);
    this.sessionArchiveCache.set(agentId, { archived, checkedAt: this.now() });
  }

  invalidateAgentArchiveCache(agentId: string) {
    this.pendingArchiveChecks.delete(agentId);
    this.sessionArchiveCache.delete(agentId);
  }

  private cachedArchiveState(agentId: string, now: number) {
    const entry = this.sessionArchiveCache.get(agentId);
    if (!entry) return undefined;
    const ttl = entry.archived ? ARCHIVE_CACHE_ARCHIVED_TTL_MS : ARCHIVE_CACHE_ACTIVE_TTL_MS;
    return now - entry.checkedAt < ttl ? entry.archived : undefined;
  }

  private removeHistory(state: State, index: number) {
    const launch = state.launches.splice(index, 1)[0]!;
    this.nextCheckAt.delete(launch.id);
    this.notifiedUnknown.delete(launch.id);
    this.invalidateAgentArchiveCache(launch.agentId);

    // A lost submit reply may be retried even after cancellation or an edit to
    // an earlier date. Keep only a request fingerprint until that retry expires.
    const now = this.now();
    const expires = launch.originalAt ?? now + MAX_SCHEDULE_DELAY_MS;
    if (expires > now) {
      state.retiredLaunchRequests ??= {};
      state.retiredLaunchRequests[requestKey(launch.requestId)] = expires;
    }
  }

  private makeRoomForLaunch(state: State): boolean {
    const { launches } = state;
    const now = this.now();
    if (state.retiredLaunchRequests) {
      for (const [key, expires] of Object.entries(state.retiredLaunchRequests)) {
        if (expires <= now) delete state.retiredLaunchRequests[key];
      }
    }
    if (launches.length < 500) return true;
    const idx = launches.findIndex(
      (item) =>
        (item.status === 'started' || item.status === 'canceled') &&
        (item.archivedAt != null ||
          (item.status === 'started' &&
            item.serverId === this.bridge.serverId &&
            this.cachedArchiveState(item.agentId, now) === true)),
    );
    if (idx < 0) return false;
    this.removeHistory(state, idx);
    return launches.length < 500;
  }

  private async refreshArchiveStates() {
    const launches = this.store.state.launches;
    const now = this.now();
    if (
      !this.stopped &&
      !this.store.fault &&
      typeof this.bridge.conversationArchivedState === 'function'
    ) {
      // Prioritize unchecked records, then the oldest attempts. Unavailable
      // sessions must not keep the rest of a long history from being checked.
      const toCheck = launches
        .filter(
          (item) =>
            item.status === 'started' &&
            item.serverId === this.bridge.serverId &&
            this.cachedArchiveState(item.agentId, now) === undefined,
        )
        .reverse()
        .sort(
          (a, b) =>
            (this.sessionArchiveCache.get(a.agentId)?.checkedAt ?? -1) -
            (this.sessionArchiveCache.get(b.agentId)?.checkedAt ?? -1),
        )
        .slice(0, 50)
        .map(({ agentId, workspaceId }) => ({ agentId, workspaceId }));
      if (toCheck.length > 0) {
        this.pendingArchiveChecks = new Set(toCheck.map(({ agentId }) => agentId));
        let checked: ReadonlyMap<string, boolean> | undefined;
        try {
          checked = await this.bridge.conversationArchivedState(toCheck);
        } catch {
          // History remains readable if the optional host status check fails.
        }
        // Archive hooks, stream updates and deletions supersede an older scan.
        const checkedAt = this.now();
        for (const agentId of this.pendingArchiveChecks) {
          this.sessionArchiveCache.set(agentId, { archived: checked?.get(agentId), checkedAt });
        }
        this.pendingArchiveChecks.clear();
      }
    }
  }

  async listSummaries(): Promise<LaunchSummary[]> {
    this.archiveRefresh ??= this.refreshArchiveStates().finally(() => {
      this.archiveRefresh = null;
    });
    await this.archiveRefresh;
    const now = this.now();
    return this.store.state.launches.map((launch) => {
      const sessionArchived =
        launch.status === 'started' &&
        launch.serverId === this.bridge.serverId &&
        this.cachedArchiveState(launch.agentId, now) === true;
      return LaunchSummary.parse({
        ...launch,
        preview: launch.text.length > 320 ? `${launch.text.slice(0, 320)}…` : launch.text,
        ...(sessionArchived ? { sessionArchived: true } : {}),
      });
    });
  }

  async submit(input: Create) {
    const receipt = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const prior = ({ launches, retiredLaunchRequests }: State) => {
      if ((retiredLaunchRequests?.[requestKey(input.requestId)] ?? 0) > this.now()) {
        throw new SubmissionRejected(
          'This schedule was removed. Open a new draft to schedule again.',
        );
      }
      const existing = launches.find((launch) => launch.requestId === input.requestId);
      if (!existing) return undefined;
      if (existing.receipt !== receipt)
        throw new Error('Request ID already used for different content');
      return { id: existing.id };
    };
    try {
      this.requireOpen();
      const existing = prior(this.store.state);
      if (existing) return existing;
      this.validateTime(input.at);
      if ('newWorkspace' in input) {
        if (typeof this.bridge.launchProject !== 'function') {
          throw new SubmissionRejected('This host does not support scheduled new workspaces.');
        }
        const project = await this.bridge
          .launchProject(input.newWorkspace.projectId)
          .catch((error) => {
            if (error instanceof SubmissionRejected) throw error;
            throw new SubmissionRejected('Could not verify the target project. Try again shortly.');
          });
        if (!project || project.rootPath !== input.newWorkspace.rootPath)
          throw new SubmissionRejected('The selected project changed or is unavailable');
        if (input.newWorkspace.isolation === 'worktree' && project.kind !== 'git')
          throw new SubmissionRejected('Worktree isolation requires a Git project');
        return await this.store.change((state) => {
          this.requireOpen();
          const saved = prior(state);
          if (saved) return saved;
          this.validateTime(input.at);
          if (!this.makeRoomForLaunch(state))
            throw new SubmissionRejected('Scheduled conversation history is full');
          const launch: Launch = {
            requestId: input.requestId,
            text: input.text,
            at: input.at,
            originalAt: input.at,
            config: input.config,
            workspaceId: newWorkspaceId(),
            directory: project.rootPath,
            newWorkspace: {
              ...input.newWorkspace,
              projectName: project.name,
            },
            id: randomUUID(),
            agentId: randomUUID(),
            serverId: this.bridge.serverId,
            workspaceName: project.name,
            revision: 0,
            status: 'scheduled',
            problem: null,
            receipt,
          };
          state.launches.push(launch);
          return { id: launch.id };
        });
      }
      const workspace = await this.bridge.launchWorkspace(input.workspaceId).catch((error) => {
        if (error instanceof SubmissionRejected) throw error;
        throw new SubmissionRejected('Could not verify the target workspace. Try again shortly.');
      });
      if (workspace?.directory !== input.directory)
        throw new SubmissionRejected('The selected workspace changed or is unavailable');
      return await this.store.change((state) => {
        this.requireOpen();
        const saved = prior(state);
        if (saved) return saved;
        this.validateTime(input.at);
        if (!this.makeRoomForLaunch(state))
          throw new SubmissionRejected('Scheduled conversation history is full');
        const launch: Launch = {
          ...input,
          originalAt: input.at,
          id: randomUUID(),
          agentId: randomUUID(),
          serverId: this.bridge.serverId,
          workspaceName: workspace.name,
          revision: 0,
          status: 'scheduled',
          problem: null,
          receipt,
        };
        state.launches.push(launch);
        return { id: launch.id };
      });
    } catch (error) {
      if (error instanceof SubmissionRejected) return { rejected: error.message };
      throw error;
    }
  }

  async edit(input: Edit) {
    this.requireOpen();
    const current = this.store.state.launches.find((launch) => launch.id === input.id);
    const confirmed =
      (input.action === 'check' || input.action === 'retry') &&
      current?.status === 'unknown' &&
      current.revision === input.revision &&
      (await this.bridge.confirmScheduledAgent(current));
    return this.store.change((state) => {
      this.requireOpen();
      const { launches } = state;
      const launch = launches.find((candidate) => candidate.id === input.id);
      if (!launch || launch.revision !== input.revision)
        throw new Error('The scheduled conversation changed. Refresh and try again.');
      if (input.action === 'archive' || input.action === 'unarchive' || input.action === 'delete') {
        if (launch.status !== 'started' && launch.status !== 'canceled') {
          throw new Error(
            'Only completed or withdrawn scheduled conversations can be archived or deleted',
          );
        }
        if (input.action === 'delete') {
          this.removeHistory(state, launches.indexOf(launch));
          return { launch, deleted: true };
        }
        launch.archivedAt = input.action === 'archive' ? this.now() : null;
        launch.revision++;
        return { launch };
      }
      if ((input.action === 'check' || input.action === 'retry') && launch.status === 'unknown') {
        if (confirmed) {
          launch.status = 'started';
          launch.startedAt ??= this.now();
          launch.problem = null;
          launch.revision++;
        } else if (input.action === 'retry') {
          if (!launchRetriesStopped(launch) || launch.serverId !== this.bridge.serverId)
            throw new Error('This scheduled conversation cannot be retried');
          // Preserve every creation ID and the original prompt. A manual retry grants
          // one submission, never a new automatic retry budget.
          launch.status = 'scheduled';
          launch.problem = null;
          launch.recoveryAttempts = MAX_RECOVERY_ATTEMPTS;
          launch.revision++;
          this.nextCheckAt.delete(launch.id);
          this.notifiedUnknown.delete(launch.id);
        }
        return { launch };
      }
      if (
        launch.status !== 'scheduled' &&
        launch.status !== 'paused' &&
        !(input.action === 'cancel' && launchRetriesStopped(launch))
      )
        throw new Error('This scheduled conversation can no longer be changed');
      switch (input.action) {
        case 'cancel':
          launch.status = 'canceled';
          launch.canceledAt = this.now();
          break;
        case 'update':
          if (launch.recoveryAttempts)
            throw new Error('Cannot change a start while its receipt is unconfirmed');
          if (!input.details) throw new Error('Enter updated message and time');
          this.validateTime(input.details.at);
          launch.text = input.details.text;
          launch.at = input.details.at;
          launch.status = 'scheduled';
          break;
        default:
          throw new Error('There is no start to verify');
      }
      launch.problem = null;
      launch.revision++;
      this.nextCheckAt.delete(launch.id);
      this.notifiedUnknown.delete(launch.id);
      return { launch };
    });
  }

  async manageHistory(input: HistoryAction) {
    this.requireOpen();
    const targets = new Map(input.targets.map(({ id, revision }) => [id, revision]));
    return this.store.change((state) => {
      this.requireOpen();
      let affected = 0;
      const now = this.now();
      for (let i = state.launches.length - 1; i >= 0; i--) {
        const item = state.launches[i]!;
        if (targets.get(item.id) !== item.revision) continue;
        if (item.status !== 'started' && item.status !== 'canceled') continue;
        if (input.action === 'delete') {
          this.removeHistory(state, i);
        } else {
          if (item.archivedAt != null) continue;
          item.archivedAt = now;
          item.revision++;
        }
        affected++;
      }
      return { affected };
    });
  }

  tick() {
    if (this.running || this.stopped || this.store.fault) return;
    const now = this.now();
    if (
      !this.store.state.launches.some(
        (job) =>
          (job.status === 'unknown' && (this.nextCheckAt.get(job.id) ?? 0) <= now) ||
          (job.status === 'scheduled' &&
            job.at <= now &&
            (this.nextCheckAt.get(job.id) ?? 0) <= now),
      )
    )
      return;
    this.running = this.startNext().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async verifyUnknown(unknown: Launch) {
    let confirmed: boolean;
    try {
      confirmed = await this.bridge.confirmScheduledAgent(unknown);
    } catch {
      this.nextCheckAt.set(unknown.id, this.now() + 5_000);
      this.onConnectionIssue?.();
      return;
    }
    if (this.stopped || this.store.fault) return;
    // A manual check, retry, or dismissal can finish while the reader is in flight.
    if (
      !this.store.state.launches.some(
        (job) => job.id === unknown.id && job.revision === unknown.revision,
      )
    )
      return;
    if (confirmed) {
      let markedStarted = false;
      await this.store.change(({ launches }) => {
        const saved = launches.find((job) => job.id === unknown.id);
        if (!saved || saved.status !== 'unknown' || saved.revision !== unknown.revision) return;
        saved.status = 'started';
        saved.startedAt ??= this.now();
        saved.problem = null;
        saved.revision++;
        markedStarted = true;
      });
      this.nextCheckAt.delete(unknown.id);
      this.notifiedUnknown.delete(unknown.id);
      if (markedStarted) {
        this.notifier?.notify({
          title: `Scheduled conversation started · ${unknown.workspaceName}`,
          body: 'Open the conversation to see the first message.',
          key: `evo-launch-started:${unknown.id}`,
          open: { type: 'agent', agentId: unknown.agentId },
          data: { launchId: unknown.id, agentId: unknown.agentId },
        });
      }
      return;
    }
    const attempts = (unknown.recoveryAttempts ?? 0) + 1;
    if (!launchRetriesStopped(unknown)) {
      await this.store.change(({ launches }) => {
        const saved = launches.find((job) => job.id === unknown.id);
        if (!saved || saved.status !== 'unknown' || saved.revision !== unknown.revision) return;
        saved.status = 'scheduled';
        saved.recoveryAttempts = attempts;
        saved.problem = 'connection';
        saved.revision++;
      });
      this.nextCheckAt.set(unknown.id, this.now() + 5_000);
      return;
    }
    this.nextCheckAt.set(unknown.id, this.now() + 60_000);
    if (!this.notifiedUnknown.has(unknown.id)) {
      this.notifiedUnknown.add(unknown.id);
      this.notifier?.notify({
        title: `Scheduled start needs attention · ${unknown.workspaceName}`,
        body: 'Could not confirm whether the conversation started.',
        key: `evo-launch-problem:${unknown.id}`,
        open: { type: 'screen', screenId: 'launches' },
        data: { launchId: unknown.id, problem: 'unconfirmed' },
      });
    }
  }

  private async startNext() {
    const now = this.now();
    const unknown = this.store.state.launches.find(
      (job) => job.status === 'unknown' && (this.nextCheckAt.get(job.id) ?? 0) <= now,
    );
    if (unknown) {
      await this.verifyUnknown(unknown);
      return;
    }
    const ready = this.store.state.launches
      .filter(
        (job) =>
          job.status === 'scheduled' && job.at <= now && (this.nextCheckAt.get(job.id) ?? 0) <= now,
      )
      .sort((left, right) => left.at - right.at)[0];
    if (!ready) return;

    const prevProblem = ready.problem;
    const launch = await this.store.change(({ launches }) => {
      if (this.stopped) return;
      const next = launches.find((job) => job.id === ready.id);
      if (
        !next ||
        next.status !== 'scheduled' ||
        next.at > this.now() ||
        (this.nextCheckAt.get(next.id) ?? 0) > this.now()
      )
        return;
      next.status = 'starting';
      next.revision++;
      return next;
    });
    if (!launch) return;

    let status: Launch['status'] = 'started';
    let problem: Launch['problem'] = null;
    try {
      await this.bridge.createScheduledAgent(launch, () => !this.stopped && !this.store.fault);
      this.nextCheckAt.delete(launch.id);
      this.notifiedUnknown.delete(launch.id);
    } catch (error) {
      if (error instanceof LaunchNotStarted && error.problem === 'permission') {
        // An earlier attempt may still have succeeded. Keep checking its receipt.
        status = launch.recoveryAttempts ? 'unknown' : 'paused';
        problem = 'permission';
        this.nextCheckAt.set(launch.id, this.now() + 60_000);
      } else if (error instanceof LaunchNotStarted) {
        status = 'scheduled';
        problem = error.problem;
        this.nextCheckAt.set(
          launch.id,
          this.now() + (error.problem === 'connection' ? 15_000 : 30_000),
        );
        if (error.problem === 'connection') this.onConnectionIssue?.();
      } else {
        status = 'unknown';
        problem = 'unconfirmed';
        this.nextCheckAt.set(launch.id, this.now() + 5_000);
        this.onConnectionIssue?.();
      }
    }
    await this.store.change(({ launches }) => {
      const saved = launches.find((job) => job.id === launch.id)!;
      saved.status = status;
      if (status === 'started') saved.startedAt ??= this.now();
      saved.problem = problem;
      saved.revision++;
    });

    if (status === 'started') {
      this.notifier?.notify({
        title: `Scheduled conversation started · ${launch.workspaceName}`,
        body: 'Open the conversation to see the first message.',
        key: `evo-launch-started:${launch.id}`,
        open: { type: 'agent', agentId: launch.agentId },
        data: { launchId: launch.id, agentId: launch.agentId },
      });
    } else if (problem === 'permission') {
      this.notifiedUnknown.add(launch.id);
      this.notifier?.notify({
        title: `Scheduled start needs attention · ${launch.workspaceName}`,
        body: 'The host denied permission to create the scheduled conversation.',
        key: `evo-launch-problem:${launch.id}`,
        open: { type: 'screen', screenId: 'launches' },
        data: { launchId: launch.id, problem },
      });
    } else if (problem === 'workspace' && prevProblem !== problem) {
      this.notifier?.notify({
        title: `Scheduled start needs attention · ${launch.workspaceName}`,
        body: 'The target workspace changed or is unavailable.',
        key: `evo-launch-problem:${launch.id}`,
        open: { type: 'screen', screenId: 'launches' },
        data: { launchId: launch.id, problem },
      });
    } else if (status === 'unknown' && (launch.recoveryAttempts ?? 0) >= MAX_RECOVERY_ATTEMPTS) {
      this.notifiedUnknown.add(launch.id);
      this.notifier?.notify({
        title: `Scheduled start needs attention · ${launch.workspaceName}`,
        body: 'Could not confirm whether the conversation started.',
        key: `evo-launch-problem:${launch.id}`,
        open: { type: 'screen', screenId: 'launches' },
        data: { launchId: launch.id, problem: problem ?? 'unconfirmed' },
      });
    }
  }
}
