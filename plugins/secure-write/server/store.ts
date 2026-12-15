import { randomUUID } from 'node:crypto';
import type { AgentToolResult, PluginHookAgent } from '@getpaseo/plugin/server';
import {
  requiresRiskConfirmation,
  validateToolInputSemantics,
  type PendingRequest,
  type RequestStatus,
  type SecureWriteConfig,
  type SecureWriteToolInput,
  type SubmitSecretResult,
  type TimelineItemData,
  type ValidatedTargetPlan,
} from '../shared/contracts';
import { inspectTargetPath, type InspectedTargetPath } from './paths';
import { executeSecureWrite, prepareWritePreview, TargetChangedError } from './writers';

interface InternalPendingRequest {
  summary: PendingRequest;
  input: SecureWriteToolInput;
  plan: ValidatedTargetPlan;
  inspected: InspectedTargetPath;
  cwd: string;
  background: boolean;
  submitting: boolean;
  committing: boolean;
  expire: () => void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal;
  onAbort: () => void;
  settle: (result: AgentToolResult) => void;
}

export interface SecureWriteBrokerDeps {
  getConfig: () => SecureWriteConfig | null;
  now?: () => number;
  homedir?: string;
  skipGitCheck?: boolean;
  onTimelineUpdate?: (agentId: string, data: TimelineItemData) => Promise<void> | void;
  onNotify?: (request: PendingRequest) => Promise<void> | void;
}

export class SecureWriteBroker {
  private disposed = false;
  private readonly pending = new Map<string, InternalPendingRequest>();
  private readonly subscribers = new Set<(requests: PendingRequest[]) => void>();
  private readonly getConfig: () => SecureWriteConfig | null;
  private readonly now: () => number;
  private readonly homedir?: string;
  private readonly skipGitCheck?: boolean;
  private readonly onTimelineUpdate?: (
    agentId: string,
    data: TimelineItemData,
  ) => Promise<void> | void;
  private readonly onNotify?: (request: PendingRequest) => Promise<void> | void;

  constructor(deps: SecureWriteBrokerDeps) {
    this.getConfig = deps.getConfig;
    this.now = deps.now ?? (() => Date.now());
    this.homedir = deps.homedir;
    this.skipGitCheck = deps.skipGitCheck;
    this.onTimelineUpdate = deps.onTimelineUpdate;
    this.onNotify = deps.onNotify;
  }

  listPending(): PendingRequest[] {
    return [...this.pending.values()]
      .map((entry) => entry.summary)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  subscribe(listener: (requests: PendingRequest[]) => void): () => void {
    this.subscribers.add(listener);
    listener(this.listPending());
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private broadcast(): void {
    const snapshot = this.listPending();
    for (const listener of this.subscribers) {
      try {
        listener(snapshot);
      } catch {
        // Ignore individual subscriber delivery errors.
      }
    }
  }

  private emitTimeline(
    summary: PendingRequest,
    status: RequestStatus,
    extra?: { createdFile?: boolean; resolvedAt?: number; targetsWritten?: string[] },
  ): void {
    if (!this.onTimelineUpdate) return;
    const data: TimelineItemData = {
      requestId: summary.requestId,
      status,
      displayPath: summary.displayPath,
      resolvedPath: summary.resolvedPath,
      outsideWorkspace: summary.outsideWorkspace,
      mode: summary.mode,
      reason: summary.reason,
      fieldLabels: summary.fields.map((f) => f.label),
      targetKeys: extra?.targetsWritten ?? summary.previewEntries.map((e) => e.key),
      createdFile: extra?.createdFile,
      createdAt: summary.createdAt,
      expiresAt: summary.expiresAt,
      resolvedAt: extra?.resolvedAt,
    };
    void Promise.resolve(this.onTimelineUpdate(summary.agentId, data)).catch(() => {});
  }

  private removeEntry(requestId: string): InternalPendingRequest | undefined {
    const entry = this.pending.get(requestId);
    if (!entry) return undefined;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.signal.removeEventListener('abort', entry.onAbort);
    this.broadcast();
    return entry;
  }

  async requestWrite(
    input: SecureWriteToolInput,
    context: { agent: PluginHookAgent; signal: AbortSignal },
  ): Promise<AgentToolResult> {
    const semantic = validateToolInputSemantics(input);
    if (!semantic.ok) {
      return { isError: true, text: semantic.error };
    }

    const config = this.getConfig();
    if (!config || (context.agent.background && !config.allowBackgroundAgents)) {
      return { isError: true, text: 'Secure Write is unavailable with the current settings.' };
    }

    let inspected: InspectedTargetPath;
    try {
      inspected = await inspectTargetPath(input.path, context.agent.cwd, {
        homedir: this.homedir,
        skipGitCheck: this.skipGitCheck,
      });
    } catch (error) {
      return {
        isError: true,
        text: error instanceof Error ? error.message : 'Could not inspect target path.',
      };
    }

    if (inspected.isDirectory) {
      return {
        isError: true,
        text: `Target path "${inspected.displayPath}" is a directory, not a file.`,
      };
    }

    if (config.pathPolicy === 'workspace-only' && inspected.outsideWorkspace) {
      return {
        isError: true,
        text: `Blocked by Secure Write settings: writing outside the agent working directory ("${inspected.displayPath}") is disabled.`,
      };
    }

    let preview;
    try {
      preview = await prepareWritePreview(
        input,
        semantic.plan,
        inspected.resolvedPath,
        inspected.fileExists,
        inspected.fileVersion,
      );
    } catch (error) {
      return {
        isError: true,
        text: error instanceof Error ? error.message : 'Target file cannot be updated safely.',
      };
    }

    if (context.signal.aborted || this.disposed) {
      return {
        isError: true,
        text: 'Secure write request was cancelled before prompting the user.',
      };
    }

    const requestId = randomUUID();
    const createdAt = this.now();
    const timeoutMs = Math.max(30, Math.min(540, config.timeoutSeconds)) * 1000;
    const expiresAt = createdAt + timeoutMs;

    const summary: PendingRequest = {
      requestId,
      agentId: context.agent.id,
      workspaceId: context.agent.workspaceId,
      agentTitle: context.agent.title,
      agentProvider: context.agent.provider,
      cwd: inspected.realCwd,
      requestedPath: inspected.requestedPath,
      resolvedPath: inspected.resolvedPath,
      displayPath: inspected.displayPath,
      symlinkTarget: inspected.symlinkTarget,
      outsideWorkspace: inspected.outsideWorkspace,
      sensitivePathKind: inspected.sensitivePathKind,
      gitWarning: inspected.gitWarning,
      fileExists: inspected.fileExists,
      willOverwrite: preview.willOverwrite,
      newFileMode: config.newFileMode,
      sharedRead:
        process.platform !== 'win32' &&
        ((inspected.existingMode ?? Number.parseInt(config.newFileMode, 8)) & 0o044) !== 0,
      mode: input.mode,
      reason: input.reason,
      fields: input.fields,
      previewEntries: preview.previewEntries,
      templatePreview: preview.templatePreview,
      createdAt,
      expiresAt,
    };

    return new Promise<AgentToolResult>((resolve) => {
      let settled = false;
      const settle = (result: AgentToolResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const onAbort = () => {
        if (entry.committing) return;
        const removed = this.removeEntry(requestId);
        if (!removed) return;
        this.emitTimeline(removed.summary, 'aborted', { resolvedAt: this.now() });
        settle({
          isError: true,
          text: 'Secure write request was aborted. No file was modified.',
          structuredContent: {
            status: 'aborted',
            path: removed.summary.displayPath,
          },
        });
      };

      const expire = () => {
        if (entry.committing) return;
        const removed = this.removeEntry(requestId);
        if (!removed) return;
        this.emitTimeline(removed.summary, 'expired', { resolvedAt: this.now() });
        settle({
          isError: true,
          text: `Timed out after ${config.timeoutSeconds}s waiting for the user to enter secret values. No file was modified.`,
          structuredContent: {
            status: 'expired',
            path: removed.summary.displayPath,
          },
        });
      };
      const timer = setTimeout(expire, timeoutMs);
      (timer as { unref?: () => void }).unref?.();

      context.signal.addEventListener('abort', onAbort, { once: true });

      const entry: InternalPendingRequest = {
        summary,
        input,
        plan: semantic.plan,
        inspected,
        cwd: context.agent.cwd,
        background: context.agent.background,
        submitting: false,
        committing: false,
        expire,
        timer,
        signal: context.signal,
        onAbort,
        settle,
      };

      this.pending.set(requestId, entry);
      this.broadcast();
      this.emitTimeline(summary, 'pending');
      if (config.notifyOnRequest && this.onNotify) {
        void Promise.resolve(this.onNotify(summary)).catch(() => {});
      }
    });
  }

  async submit(input: {
    requestId: string;
    values: Record<string, string>;
    confirmRisk?: boolean;
  }): Promise<SubmitSecretResult> {
    const entry = this.pending.get(input.requestId);
    if (entry && this.now() >= entry.summary.expiresAt) entry.expire();
    if (!entry || !this.pending.has(input.requestId)) {
      return {
        status: 'not_found',
        error: 'This secure write request is no longer active.',
      };
    }

    if (
      [...this.pending.values()].some(
        (pending) =>
          pending.submitting && pending.inspected.resolvedPath === entry.inspected.resolvedPath,
      )
    ) {
      return {
        status: 'error',
        code: 'busy',
        error: 'A write to this file is in progress.',
      };
    }

    if (requiresRiskConfirmation(entry.summary) && !input.confirmRisk) {
      return {
        status: 'validation_error',
        error: 'Please confirm that you verified the target path before writing.',
      };
    }

    const fieldErrors: Record<string, string> = {};
    let nonEmptyCount = 0;
    for (const field of entry.input.fields) {
      const value = input.values[field.id];
      const hasValue = typeof value === 'string' && value.length > 0;
      if (hasValue) {
        nonEmptyCount++;
      } else if (field.required !== false) {
        fieldErrors[field.id] = 'required';
      }
    }

    if (Object.keys(fieldErrors).length > 0) {
      return {
        status: 'validation_error',
        error: 'Please fill in all required secret fields.',
        fieldErrors,
      };
    }

    if (nonEmptyCount === 0) {
      return {
        status: 'validation_error',
        error: 'Enter at least one value, or decline the request.',
      };
    }

    const checkActive = () => {
      if (this.now() >= entry.summary.expiresAt) entry.expire();
      if (!this.pending.has(input.requestId)) throw new Error('Request ended.');
      const config = this.getConfig();
      if (
        !config ||
        (entry.background && !config.allowBackgroundAgents) ||
        (entry.summary.outsideWorkspace && config.pathPolicy === 'workspace-only') ||
        (!entry.summary.fileExists && config.newFileMode !== entry.summary.newFileMode)
      ) {
        throw new TargetChangedError();
      }
    };
    entry.submitting = true;
    try {
      checkActive();
      const current = await inspectTargetPath(entry.input.path, entry.cwd, {
        homedir: this.homedir,
        skipGitCheck: this.skipGitCheck,
      });
      const approved = entry.inspected;
      if (
        current.realCwd !== approved.realCwd ||
        current.resolvedPath !== approved.resolvedPath ||
        current.fileVersion !== approved.fileVersion ||
        current.gitWarning !== approved.gitWarning ||
        current.symlinkTarget !== approved.symlinkTarget
      ) {
        throw new TargetChangedError();
      }
      checkActive();
      const outcome = await executeSecureWrite(
        entry.input,
        entry.plan,
        entry.inspected.resolvedPath,
        input.values,
        {
          newFileMode: entry.summary.newFileMode,
          signal: entry.signal,
          expectedVersion: approved.fileVersion,
          beforeCommit: () => {
            // Once the OS has the publish operation, only its result can settle this request.
            checkActive();
            entry.committing = true;
          },
        },
      );

      // Remove only after the atomic write succeeds.
      this.removeEntry(input.requestId);
      const resolvedAt = this.now();

      this.emitTimeline(entry.summary, 'written', {
        createdFile: outcome.createdFile,
        targetsWritten: outcome.targetsWritten,
        resolvedAt,
      });

      entry.settle({
        text: `Securely wrote ${outcome.fieldsWritten} secret field(s) to ${entry.summary.displayPath} (${entry.summary.mode} mode) directly from user input, bypassing agent context. Do NOT read back, print, or inspect the secret values written to this file.`,
        structuredContent: {
          status: 'written',
          path: entry.summary.displayPath,
          mode: entry.summary.mode,
          targetsWritten: outcome.targetsWritten,
          fieldsWritten: outcome.fieldsWritten,
          createdFile: outcome.createdFile,
          bypassedAgent: true,
        },
      });

      return {
        status: 'written',
        path: entry.summary.displayPath,
        createdFile: outcome.createdFile,
        fieldsWritten: outcome.fieldsWritten,
      };
    } catch (error) {
      entry.committing = false;
      entry.submitting = false;
      if (entry.signal.aborted || this.disposed) entry.onAbort();
      if (this.now() >= entry.summary.expiresAt) entry.expire();
      if (!this.pending.has(input.requestId)) {
        return { status: 'not_found', error: 'This request is no longer active.' };
      }
      if (error instanceof TargetChangedError) {
        this.removeEntry(input.requestId);
        this.emitTimeline(entry.summary, 'aborted', { resolvedAt: this.now() });
        entry.settle({
          isError: true,
          text: error.message,
          structuredContent: {
            status: 'aborted',
            path: entry.summary.displayPath,
          },
        });
        return { status: 'error', code: 'target_changed', error: error.message };
      }
      // Never forward arbitrary exception text from a write containing user input.
      return { status: 'error', code: 'write_failed', error: 'Could not write the target file.' };
    }
  }

  reject(requestId: string): { ok: boolean; status: 'cancelled' | 'not_found' | 'busy' } {
    const entry = this.pending.get(requestId);
    if (entry?.submitting) return { ok: false, status: 'busy' };
    if (!entry) {
      return { ok: false, status: 'not_found' };
    }
    this.removeEntry(requestId);
    this.emitTimeline(entry.summary, 'cancelled', { resolvedAt: this.now() });
    entry.settle({
      isError: false,
      text: `The user declined the secure write request for ${entry.summary.displayPath}. No file was modified.`,
      structuredContent: {
        status: 'cancelled',
        path: entry.summary.displayPath,
      },
    });
    return { ok: true, status: 'cancelled' };
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.pending.values()) entry.onAbort();
    this.subscribers.clear();
  }
}
