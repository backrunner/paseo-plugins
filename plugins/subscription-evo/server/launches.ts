import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { launchEdit } from '../shared/contracts';
import {
  launchRetriesStopped,
  MAX_RECOVERY_ATTEMPTS,
  type Launch,
  type LaunchInput,
} from '../shared/model';
import type { Store } from './store';
import { SubmissionRejected } from './rejection';
import type { Notifier } from './usage';

type Create = z.output<typeof LaunchInput>;
type Edit = z.output<typeof launchEdit.input>;
type Workspace = { name: string; directory: string };
type Project = { name: string; rootPath: string; kind: 'git' | 'non_git' | 'directory' };
type Problem = Exclude<Launch['problem'], null>;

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
}

export class LaunchQueue {
  private stopped = false;
  private running: Promise<void> | null = null;
  private nextCheckAt = new Map<string, number>();
  private notifiedUnknown = new Set<string>();

  constructor(
    private readonly store: Store,
    private readonly bridge: LaunchBridge,
    private readonly now: () => number,
    private readonly notifier?: Notifier,
    private readonly onConnectionIssue?: () => void,
  ) {}

  onReconnected() {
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
    if (at <= now || at > now + 365 * 86_400_000)
      throw new SubmissionRejected('Choose a future time within one year');
  }

  async submit(input: Create) {
    const receipt = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const prior = (launches: Launch[]) => {
      const existing = launches.find((launch) => launch.requestId === input.requestId);
      if (!existing) return undefined;
      if (existing.receipt !== receipt)
        throw new Error('Request ID already used for different content');
      return { id: existing.id };
    };
    try {
      this.requireOpen();
      const existing = prior(this.store.state.launches);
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
        return await this.store.change(({ launches }) => {
          this.requireOpen();
          const saved = prior(launches);
          if (saved) return saved;
          this.validateTime(input.at);
          if (launches.length >= 500)
            throw new SubmissionRejected('Scheduled conversation history is full');
          const launch: Launch = {
            requestId: input.requestId,
            text: input.text,
            at: input.at,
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
          launches.push(launch);
          return { id: launch.id };
        });
      }
      const workspace = await this.bridge.launchWorkspace(input.workspaceId).catch((error) => {
        if (error instanceof SubmissionRejected) throw error;
        throw new SubmissionRejected('Could not verify the target workspace. Try again shortly.');
      });
      if (workspace?.directory !== input.directory)
        throw new SubmissionRejected('The selected workspace changed or is unavailable');
      return await this.store.change(({ launches }) => {
        this.requireOpen();
        const saved = prior(launches);
        if (saved) return saved;
        this.validateTime(input.at);
        if (launches.length >= 500)
          throw new SubmissionRejected('Scheduled conversation history is full');
        const launch: Launch = {
          ...input,
          id: randomUUID(),
          agentId: randomUUID(),
          serverId: this.bridge.serverId,
          workspaceName: workspace.name,
          revision: 0,
          status: 'scheduled',
          problem: null,
          receipt,
        };
        launches.push(launch);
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
    return this.store.change(({ launches }) => {
      this.requireOpen();
      const launch = launches.find((candidate) => candidate.id === input.id);
      if (!launch || launch.revision !== input.revision)
        throw new Error('The scheduled conversation changed. Refresh and try again.');
      if ((input.action === 'check' || input.action === 'retry') && launch.status === 'unknown') {
        if (confirmed) {
          launch.status = 'started';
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
