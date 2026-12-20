import type { PluginHandlerContext } from '@getpaseo/plugin/server';
import { stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { ClaudeTranscriptReader, type ClaudeSessionState } from './claude';
import {
  canonicalizePath,
  inspectGit,
  isSameOrInside,
  isSamePath,
  listWorktrees,
  matchWorktree,
  normalizeComparePath,
  type GitCheckout,
  type WorktreeEntry,
} from './git';
import { analyzeShellCommand } from './shell';

export type SessionClient = PluginHandlerContext['paseo'];
export type RefreshedAgent = NonNullable<
  Awaited<ReturnType<ReturnType<SessionClient['agents']['ref']>['refresh']>>
>['agent'];
export type TimelinePage = Awaited<
  ReturnType<ReturnType<SessionClient['agents']['ref']>['timeline']['refetch']>
>;
export type TimelineEntry = TimelinePage['entries'][number];

export interface SessionTarget {
  agentId: string;
  workspaceId: string;
}

export type ResolvedSessionGit =
  | { kind: 'directory'; cwd: string; registeredCwd: string }
  | {
      kind: 'main' | 'linked';
      cwd: string;
      registeredCwd: string;
      root: string;
      commonDir: string;
      branch: string | null;
      commit: string | null;
      source: 'session' | 'timeline' | 'claude';
      recordedBranch: string | null;
    };

type SignalKind =
  | 'worktree_enter'
  | 'worktree_exit'
  | 'write'
  | 'shell_cd'
  | 'shell_git'
  | 'shell_cwd'
  | 'worktree_add'
  | 'read';

interface RawTimelineSignal {
  kind: SignalKind;
  path?: string;
  branch?: string | null;
  tier: 1 | 2 | 3 | 4;
  readOnly?: boolean;
  seq: number;
  turnId?: string;
  timestamp?: string;
}

interface MatchedTimelineSignal extends RawTimelineSignal {
  worktreeRoot: string;
  canonicalPath: string;
}

interface BranchEvent {
  path: string;
  branch: string;
  seq: number;
  timestamp?: string;
}

interface CachedResolution {
  agentUpdatedAt: string;
  activeTurnId: string | null;
  status: string;
  worktreesKey: string;
  resolvedCwd: string;
  resolvedRoot: string | null;
  source: 'session' | 'timeline' | 'claude';
  timelineBranch: { root: string; branch: string; timestampMs: number | null } | null;
  cachedAt: number;
}

interface BranchRecord {
  root: string;
  branch: string;
  at: number;
}

const TIMELINE_PAGE_LIMIT = 60;
const TIMELINE_MAX_PAGES = 3;
const MAX_CACHE_ENTRIES = 500;
const RUNNING_CACHE_TTL_MS = 2_000;
const CONFIG_CACHE_TTL_MS = 60_000;

export function isWorkingAgent(agent: {
  status: string;
  activeTurn?: unknown;
  backgroundWork?: { count?: number } | null;
  attentionReason?: string | null;
}): boolean {
  return (
    agent.status === 'running' ||
    agent.status === 'initializing' ||
    !!agent.activeTurn ||
    !!agent.backgroundWork?.count ||
    agent.attentionReason === 'permission'
  );
}

export function isSwitchableStatus(status: string): boolean {
  return status === 'idle' || status === 'closed';
}

function isClaudeProvider(provider: string): boolean {
  return provider === 'claude' || provider.startsWith('claude/');
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function findExistingDirectory(input: string): Promise<string | null> {
  let current = input;
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const info = await stat(current);
      if (info.isDirectory()) return current;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

function extractPathsFromUnknown(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || out.length >= 12 || value == null) return;
  if (typeof value === 'string') {
    const matches = value.match(/(?:\/[^\s"'`<>|;]+|[A-Za-z]:\\[^\s"'`<>|;]+)/g);
    if (matches) {
      for (const match of matches) {
        const cleaned = match.replace(/[.,:;)\]}]+$/, '');
        if (cleaned.length > 1) out.push(cleaned);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractPathsFromUnknown(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['worktreePath', 'worktree_path', 'path', 'cwd', 'directory']) {
      const candidate = record[key];
      if (typeof candidate === 'string' && isAbsolute(candidate)) {
        out.unshift(candidate);
      }
    }
    for (const val of Object.values(record)) {
      extractPathsFromUnknown(val, out, depth + 1);
    }
  }
}

function extractWorktreeNameFromInput(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const name = (input as Record<string, unknown>).name;
  if (typeof name === 'string' && name.trim() && !/[/\\]/.test(name) && name !== '..') {
    return name.trim();
  }
  return null;
}

export function extractSignalsFromEntries(
  entriesNewestFirst: readonly TimelineEntry[],
  registeredCwd: string,
  mainWorktreeRoot?: string | null,
): { signals: RawTimelineSignal[]; branchEvents: BranchEvent[] } {
  const signals: RawTimelineSignal[] = [];
  const branchEvents: BranchEvent[] = [];

  for (const entry of entriesNewestFirst) {
    const item = entry.item;
    if (item.type !== 'tool_call') continue;
    if (item.status === 'failed' || item.status === 'canceled') continue;

    const detail = item.detail;
    const baseMeta = {
      seq: entry.seqEnd,
      turnId: entry.turnId,
      timestamp: entry.timestamp,
    };

    if (detail.type === 'worktree_setup') {
      if (typeof detail.worktreePath === 'string' && isAbsolute(detail.worktreePath)) {
        signals.push({
          kind: 'worktree_enter',
          path: detail.worktreePath,
          branch: detail.branchName || null,
          tier: 4,
          ...baseMeta,
        });
        if (detail.branchName) {
          branchEvents.push({
            path: detail.worktreePath,
            branch: detail.branchName,
            seq: entry.seqEnd,
            timestamp: entry.timestamp,
          });
        }
      }
      continue;
    }

    if (item.name === 'ExitWorktree' && item.status === 'completed') {
      signals.push({
        kind: 'worktree_exit',
        tier: 4,
        ...baseMeta,
      });
      continue;
    }

    if (item.name === 'EnterWorktree' && item.status === 'completed') {
      const candidates: string[] = [];
      if (detail.type === 'unknown') {
        extractPathsFromUnknown(detail.output, candidates);
        extractPathsFromUnknown(detail.input, candidates);
        const name = extractWorktreeNameFromInput(detail.input);
        if (name && mainWorktreeRoot) {
          candidates.push(join(mainWorktreeRoot, '.claude', 'worktrees', name));
        }
      } else if (detail.type === 'plain_text') {
        extractPathsFromUnknown(detail.text, candidates);
        extractPathsFromUnknown(detail.label, candidates);
      }
      for (const path of candidates) {
        if (isAbsolute(path)) {
          signals.push({
            kind: 'worktree_enter',
            path,
            tier: 4,
            ...baseMeta,
          });
        }
      }
      continue;
    }

    if (detail.type === 'edit' || detail.type === 'write') {
      if (typeof detail.filePath === 'string' && isAbsolute(detail.filePath)) {
        signals.push({
          kind: 'write',
          path: dirname(detail.filePath),
          tier: 3,
          ...baseMeta,
        });
      }
      continue;
    }

    if (detail.type === 'shell') {
      const explicitCwd =
        typeof detail.cwd === 'string' && isAbsolute(detail.cwd) ? detail.cwd : null;
      const baseCwd = explicitCwd ?? registeredCwd;
      const analysis = analyzeShellCommand(detail.command ?? '', baseCwd);
      const commandSucceeded = detail.exitCode == null || detail.exitCode === 0;

      // Record in reverse execution order (most recent step inside command first).
      for (let i = analysis.localBranchSwitches.length - 1; i >= 0; i -= 1) {
        const sw = analysis.localBranchSwitches[i];
        if (commandSucceeded) {
          branchEvents.push({
            path: sw.cwd,
            branch: sw.branch,
            seq: entry.seqEnd,
            timestamp: entry.timestamp,
          });
        }
      }

      for (let i = analysis.gitTargets.length - 1; i >= 0; i -= 1) {
        const target = analysis.gitTargets[i];
        if (target.switchedBranch && commandSucceeded) {
          branchEvents.push({
            path: target.path,
            branch: target.switchedBranch,
            seq: entry.seqEnd,
            timestamp: entry.timestamp,
          });
        }
        signals.push({
          kind: target.mutating ? 'shell_git' : 'read',
          path: target.path,
          branch: target.switchedBranch,
          tier: target.mutating ? 3 : 1,
          readOnly: !target.mutating,
          ...baseMeta,
        });
      }

      for (let i = analysis.cdTargets.length - 1; i >= 0; i -= 1) {
        signals.push({
          kind: 'shell_cd',
          path: analysis.cdTargets[i],
          tier: 3,
          readOnly: analysis.readOnly,
          ...baseMeta,
        });
      }

      if (commandSucceeded) {
        for (let i = analysis.worktreeAdds.length - 1; i >= 0; i -= 1) {
          const added = analysis.worktreeAdds[i];
          signals.push({
            kind: 'worktree_add',
            path: added.path,
            branch: added.branch,
            tier: 2,
            ...baseMeta,
          });
        }
      }

      if (explicitCwd) {
        signals.push({
          kind: 'shell_cwd',
          path: explicitCwd,
          tier: 3,
          readOnly: analysis.readOnly,
          ...baseMeta,
        });
      }
      continue;
    }

    if (detail.type === 'read') {
      if (typeof detail.filePath === 'string' && isAbsolute(detail.filePath)) {
        signals.push({
          kind: 'read',
          path: dirname(detail.filePath),
          tier: 1,
          readOnly: true,
          ...baseMeta,
        });
      }
      continue;
    }

    if (detail.type === 'search' && Array.isArray(detail.filePaths)) {
      let count = 0;
      for (const filePath of detail.filePaths) {
        if (count >= 5) break;
        if (typeof filePath === 'string' && isAbsolute(filePath)) {
          signals.push({
            kind: 'read',
            path: dirname(filePath),
            tier: 1,
            readOnly: true,
            ...baseMeta,
          });
          count += 1;
        }
      }
    }
  }

  return { signals, branchEvents };
}

function pickFromMatchedSignals(
  matched: readonly MatchedTimelineSignal[],
  baseRoot: string,
): { worktreeRoot: string; cwd: string; source: 'session' | 'timeline' } | null {
  const strong = matched.filter((s) => s.tier >= 3);
  if (strong.length > 0) {
    const newest = strong[0];
    if (newest.kind === 'worktree_exit') {
      return { worktreeRoot: baseRoot, cwd: baseRoot, source: 'timeline' };
    }
    if (newest.kind === 'worktree_enter' || newest.kind === 'write') {
      return { worktreeRoot: newest.worktreeRoot, cwd: newest.canonicalPath, source: 'timeline' };
    }

    // For shell_cwd / shell_cd in the default base worktree running a purely read-only inspection
    // (e.g., `pwd; git status`), avoid flickering away if the agent was just actively
    // working in a linked worktree right before this single read-only call.
    if (
      (newest.kind === 'shell_cwd' || newest.kind === 'shell_cd') &&
      newest.readOnly &&
      isSamePath(newest.worktreeRoot, baseRoot)
    ) {
      const prior = strong.slice(1).filter((s) => s.seq !== newest.seq);
      if (
        prior.length >= 2 &&
        !isSamePath(prior[0].worktreeRoot, baseRoot) &&
        isSamePath(prior[0].worktreeRoot, prior[1].worktreeRoot)
      ) {
        return {
          worktreeRoot: prior[0].worktreeRoot,
          cwd: prior[0].canonicalPath,
          source: 'timeline',
        };
      }
    }

    return { worktreeRoot: newest.worktreeRoot, cwd: newest.canonicalPath, source: 'timeline' };
  }

  const tier2 = matched.find((s) => s.tier === 2);
  if (tier2) {
    return { worktreeRoot: tier2.worktreeRoot, cwd: tier2.canonicalPath, source: 'timeline' };
  }

  const reads = matched.filter((s) => s.tier === 1).slice(0, 8);
  if (reads.length > 0) {
    const counts = new Map<string, { count: number; latest: MatchedTimelineSignal }>();
    for (const r of reads) {
      const key = normalizeComparePath(r.worktreeRoot);
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(key, { count: 1, latest: r });
      }
    }
    let best: { count: number; latest: MatchedTimelineSignal } | null = null;
    for (const entry of counts.values()) {
      if (!best || entry.count > best.count) {
        best = entry;
      }
    }
    if (
      best &&
      !isSamePath(best.latest.worktreeRoot, baseRoot) &&
      (best.count >= 2 || reads.length === 1)
    ) {
      return {
        worktreeRoot: best.latest.worktreeRoot,
        cwd: best.latest.canonicalPath,
        source: 'timeline',
      };
    }
  }

  return null;
}

function worktreesFingerprint(worktrees: readonly WorktreeEntry[]): string {
  return worktrees.map((w) => normalizeComparePath(w.root)).join('\0');
}

export class SessionGitResolver {
  private readonly claudeReader = new ClaudeTranscriptReader();
  private readonly resolutionCache = new Map<string, CachedResolution>();
  private readonly observedBranches = new Map<string, BranchRecord>();
  private readonly manualSwitches = new Map<string, BranchRecord>();
  private claudeConfigCache: { value: string | undefined; fetchedAt: number } | null = null;

  private setBounded<K, V>(map: Map<K, V>, key: K, value: V) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > MAX_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }

  invalidateAgent(agentId: string) {
    this.resolutionCache.delete(agentId);
  }

  removeAgent(agentId: string) {
    this.resolutionCache.delete(agentId);
    this.observedBranches.delete(agentId);
    this.manualSwitches.delete(agentId);
  }

  invalidateAllWorktrees() {
    this.resolutionCache.clear();
  }

  recordManualSwitch(agentId: string, root: string, branch: string) {
    const now = Date.now();
    this.setBounded(this.manualSwitches, agentId, { root, branch, at: now });
    this.setBounded(this.observedBranches, agentId, { root, branch, at: now });
    this.resolutionCache.delete(agentId);
  }

  async observeTurnFinished(paseo: SessionClient, agentId: string) {
    this.resolutionCache.delete(agentId);
    const refreshed = (
      await paseo.agents
        .ref(agentId)
        .refresh()
        .catch(() => null)
    )?.agent;
    if (!refreshed || refreshed.archivedAt) return;
    const resolved = await this.resolve(paseo, refreshed, { bypassCache: true }).catch(() => null);
    if (resolved && resolved.kind !== 'directory' && resolved.branch) {
      this.setBounded(this.observedBranches, agentId, {
        root: resolved.root,
        branch: resolved.branch,
        at: Date.now(),
      });
    }
  }

  private async getClaudeConfigDir(paseo: SessionClient): Promise<string | undefined> {
    const now = Date.now();
    if (this.claudeConfigCache && now - this.claudeConfigCache.fetchedAt < CONFIG_CACHE_TTL_MS) {
      return this.claudeConfigCache.value;
    }
    let configured: string | undefined;
    try {
      const cfg = (await paseo.config.get())?.config as
        | { providers?: { claude?: { env?: Record<string, string | undefined> } } }
        | undefined;
      configured = cfg?.providers?.claude?.env?.CLAUDE_CONFIG_DIR;
    } catch {
      configured = undefined;
    }
    const value = configured || process.env.CLAUDE_CONFIG_DIR;
    this.claudeConfigCache = { value, fetchedAt: now };
    return value;
  }

  private async readClaudeState(
    paseo: SessionClient,
    agent: RefreshedAgent,
  ): Promise<ClaudeSessionState | null> {
    if (!isClaudeProvider(agent.provider)) return null;
    const sessionId = agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId ?? null;
    if (!sessionId) return null;
    const claudeConfigDir = await this.getClaudeConfigDir(paseo);
    return this.claudeReader.read({
      cwd: agent.cwd,
      claudeConfigDir,
      sessionId,
    });
  }

  private async fetchTimelineTail(paseo: SessionClient, agentId: string): Promise<TimelineEntry[]> {
    const handle = paseo.agents.ref(agentId);
    const collectedNewestFirst: TimelineEntry[] = [];
    let page: TimelinePage;
    try {
      page = await handle.timeline.refetch({ direction: 'tail', limit: TIMELINE_PAGE_LIMIT });
    } catch {
      return [];
    }
    const initialEpoch = page.epoch;

    for (let pageIdx = 0; pageIdx < TIMELINE_MAX_PAGES; pageIdx += 1) {
      if (page.error || page.staleCursor || page.gap || page.epoch !== initialEpoch) {
        break;
      }
      for (let i = page.entries.length - 1; i >= 0; i -= 1) {
        collectedNewestFirst.push(page.entries[i]);
      }

      // Stop paging once we have seen enough path/worktree-relevant tool calls.
      let relevantCount = 0;
      let hasStrong = false;
      for (const entry of collectedNewestFirst) {
        const item = entry.item;
        if (item.type !== 'tool_call') continue;
        if (item.status === 'failed' || item.status === 'canceled') continue;
        const det = item.detail;
        if (
          det.type === 'worktree_setup' ||
          det.type === 'shell' ||
          det.type === 'edit' ||
          det.type === 'write' ||
          item.name === 'EnterWorktree' ||
          item.name === 'ExitWorktree'
        ) {
          relevantCount += 1;
          hasStrong = true;
        } else if (
          det.type === 'read' ||
          (det.type === 'search' && Array.isArray(det.filePaths) && det.filePaths.length > 0)
        ) {
          relevantCount += 1;
        }
        if (hasStrong && relevantCount >= 3) return collectedNewestFirst;
      }

      if (!page.hasOlder || !page.startCursor || pageIdx + 1 >= TIMELINE_MAX_PAGES) break;
      try {
        page = await handle.timeline.refetch({
          direction: 'before',
          cursor: page.startCursor,
          limit: TIMELINE_PAGE_LIMIT,
        });
      } catch {
        break;
      }
    }

    return collectedNewestFirst;
  }

  private computeRecordedBranch(params: {
    agent: RefreshedAgent;
    resolvedRoot: string;
    liveBranch: string | null;
    claudeState: ClaudeSessionState | null;
    claudeMatchedRoot: string | null;
    timelineBranch: { root: string; branch: string; timestampMs: number | null } | null;
  }): string | null {
    const { agent, resolvedRoot, liveBranch, claudeState, claudeMatchedRoot, timelineBranch } =
      params;

    if (isWorkingAgent(agent)) {
      if (liveBranch) {
        this.setBounded(this.observedBranches, agent.id, {
          root: resolvedRoot,
          branch: liveBranch,
          at: Date.now(),
        });
      }
      return null;
    }

    const manual = this.manualSwitches.get(agent.id);
    const manualInRoot = manual && isSamePath(manual.root, resolvedRoot) ? manual : null;

    const candidates: Array<{ branch: string; at: number }> = [];
    const consider = (branch: string | null | undefined, at: number | null) => {
      if (!branch) return;
      const effectiveAt = at ?? 0;
      if (manualInRoot && effectiveAt <= manualInRoot.at) return;
      candidates.push({ branch, at: effectiveAt });
    };

    if (
      claudeState?.gitBranch &&
      claudeMatchedRoot &&
      isSamePath(claudeMatchedRoot, resolvedRoot)
    ) {
      consider(
        claudeState.gitBranch,
        parseTimestampMs(claudeState.timestamp) ?? claudeState.mtimeMs,
      );
    }

    if (timelineBranch && isSamePath(timelineBranch.root, resolvedRoot)) {
      consider(timelineBranch.branch, timelineBranch.timestampMs);
    }

    const observed = this.observedBranches.get(agent.id);
    if (observed && isSamePath(observed.root, resolvedRoot)) {
      consider(observed.branch, observed.at);
    }

    let best: { branch: string; at: number } | null = null;
    for (const item of candidates) {
      if (!best || item.at >= best.at) best = item;
    }

    if (best && liveBranch && best.branch !== liveBranch) {
      return best.branch;
    }
    return null;
  }

  async resolve(
    paseo: SessionClient,
    agent: RefreshedAgent,
    options?: { bypassCache?: boolean; pathCache?: Map<string, string> },
  ): Promise<ResolvedSessionGit> {
    const pathCache = options?.pathCache ?? new Map<string, string>();
    const registeredCwd = await canonicalizePath(agent.cwd, pathCache);
    const base = await inspectGit(registeredCwd, pathCache);
    const claudeState = await this.readClaudeState(paseo, agent);
    const claudeCanonicalCwd = claudeState
      ? await canonicalizePath(claudeState.cwd, pathCache)
      : null;

    // Case 1: Registered agent.cwd is inside a Git repository.
    if (base.kind !== 'directory') {
      const worktrees = await listWorktrees(base.root, pathCache);
      const wtKey = worktreesFingerprint(worktrees);
      const claudeMatched = claudeCanonicalCwd
        ? matchWorktree(claudeCanonicalCwd, worktrees)
        : null;

      // Fast path: only a single live worktree exists for this repository.
      if (worktrees.length <= 1) {
        const recordedBranch = this.computeRecordedBranch({
          agent,
          resolvedRoot: base.root,
          liveBranch: base.branch,
          claudeState,
          claudeMatchedRoot: claudeMatched?.root ?? null,
          timelineBranch: null,
        });
        return {
          kind: base.kind,
          cwd: base.cwd,
          registeredCwd,
          root: base.root,
          commonDir: base.commonDir,
          branch: base.branch,
          commit: base.commit,
          source: 'session',
          recordedBranch,
        };
      }

      // Check cache when agent metadata and live worktree list haven't changed.
      const cached = options?.bypassCache ? undefined : this.resolutionCache.get(agent.id);
      const activeTurnId = agent.activeTurn?.turnId ?? null;
      const cacheFresh =
        cached &&
        cached.worktreesKey === wtKey &&
        cached.agentUpdatedAt === agent.updatedAt &&
        cached.activeTurnId === activeTurnId &&
        cached.status === agent.status &&
        (!isWorkingAgent(agent) || Date.now() - cached.cachedAt < RUNNING_CACHE_TTL_MS);

      let resolvedCwd = base.cwd;
      let resolvedRoot = base.root;
      let source: 'session' | 'timeline' | 'claude' = 'session';
      let timelineBranch: CachedResolution['timelineBranch'] = null;

      if (cacheFresh && cached.resolvedRoot) {
        resolvedCwd = cached.resolvedCwd;
        resolvedRoot = cached.resolvedRoot;
        source = cached.source;
        timelineBranch = cached.timelineBranch;
      } else {
        const mainWorktreeRoot = worktrees.find((w) => w.isMain)?.root ?? null;
        const entriesNewestFirst = await this.fetchTimelineTail(paseo, agent.id);
        const { signals, branchEvents } = extractSignalsFromEntries(
          entriesNewestFirst,
          registeredCwd,
          mainWorktreeRoot,
        );

        const matchedSignals: MatchedTimelineSignal[] = [];
        for (const signal of signals) {
          if (signal.kind === 'worktree_exit') {
            matchedSignals.push({
              ...signal,
              worktreeRoot: base.root,
              canonicalPath: base.root,
            });
            continue;
          }
          if (!signal.path) continue;
          const canon = await canonicalizePath(signal.path, pathCache);
          const wt = matchWorktree(canon, worktrees);
          if (!wt) continue;
          matchedSignals.push({
            ...signal,
            worktreeRoot: wt.root,
            canonicalPath: canon,
          });
        }

        // Capture newest explicit git switch / checkout -b in any live worktree.
        for (const ev of branchEvents) {
          const canon = await canonicalizePath(ev.path, pathCache);
          const wt = matchWorktree(canon, worktrees);
          if (wt) {
            timelineBranch = {
              root: wt.root,
              branch: ev.branch,
              timestampMs: parseTimestampMs(ev.timestamp),
            };
            break;
          }
        }

        const timelinePick = pickFromMatchedSignals(matchedSignals, base.root);

        // Combine Claude native live cwd (when moved off base.root) with timeline signals.
        if (claudeMatched && !isSamePath(claudeMatched.root, base.root)) {
          const claudeTs = parseTimestampMs(claudeState?.timestamp) ?? claudeState?.mtimeMs ?? 0;
          const newestStrong = matchedSignals.find((s) => s.tier >= 3);
          const newestStrongTs = parseTimestampMs(newestStrong?.timestamp) ?? 0;
          const timelineOverridesClaude =
            newestStrong &&
            newestStrongTs > claudeTs &&
            (newestStrong.kind === 'worktree_exit' ||
              newestStrong.kind === 'worktree_enter' ||
              newestStrong.kind === 'write') &&
            !isSamePath(newestStrong.worktreeRoot, claudeMatched.root);

          if (timelineOverridesClaude && timelinePick) {
            resolvedRoot = timelinePick.worktreeRoot;
            resolvedCwd = timelinePick.cwd;
            source = timelinePick.source;
          } else {
            resolvedRoot = claudeMatched.root;
            resolvedCwd = claudeCanonicalCwd ?? claudeMatched.root;
            source = 'claude';
          }
        } else if (timelinePick) {
          resolvedRoot = timelinePick.worktreeRoot;
          resolvedCwd = timelinePick.cwd;
          source = isSamePath(timelinePick.worktreeRoot, base.root) ? 'session' : 'timeline';
        }

        this.setBounded(this.resolutionCache, agent.id, {
          agentUpdatedAt: agent.updatedAt,
          activeTurnId,
          status: agent.status,
          worktreesKey: wtKey,
          resolvedCwd,
          resolvedRoot,
          source,
          timelineBranch,
          cachedAt: Date.now(),
        });
      }

      // Live inspect the resolved worktree (falling back to base if removed concurrently).
      let live: Extract<GitCheckout, { kind: 'main' | 'linked' }>;
      if (isSamePath(resolvedRoot, base.root)) {
        live = base;
      } else {
        try {
          const inspected = await inspectGit(resolvedRoot, pathCache);
          live =
            inspected.kind !== 'directory' && isSamePath(inspected.commonDir, base.commonDir)
              ? inspected
              : base;
        } catch {
          live = base;
          source = 'session';
          resolvedCwd = base.cwd;
        }
      }

      let finalCwd = isSameOrInside(resolvedCwd, live.root) ? resolvedCwd : live.root;
      if (!isSamePath(finalCwd, live.root)) {
        const exists = await stat(finalCwd)
          .then((s) => s.isDirectory())
          .catch(() => false);
        if (!exists) finalCwd = live.root;
      }
      const recordedBranch = this.computeRecordedBranch({
        agent,
        resolvedRoot: live.root,
        liveBranch: live.branch,
        claudeState,
        claudeMatchedRoot: claudeMatched?.root ?? null,
        timelineBranch,
      });

      return {
        kind: live.kind,
        cwd: finalCwd,
        registeredCwd,
        root: live.root,
        commonDir: live.commonDir,
        branch: live.branch,
        commit: live.commit,
        source: isSamePath(live.root, base.root) ? 'session' : source,
        recordedBranch,
      };
    }

    // Case 2: Registered agent.cwd is NOT a Git repository (e.g., parent folder like ~/projects).
    if (claudeCanonicalCwd) {
      const existingClaudeDir = await findExistingDirectory(claudeCanonicalCwd);
      const claudeGit = existingClaudeDir
        ? await inspectGit(existingClaudeDir, pathCache).catch(() => null)
        : null;
      if (claudeGit && claudeGit.kind !== 'directory') {
        const recordedBranch = this.computeRecordedBranch({
          agent,
          resolvedRoot: claudeGit.root,
          liveBranch: claudeGit.branch,
          claudeState,
          claudeMatchedRoot: claudeGit.root,
          timelineBranch: null,
        });
        return {
          kind: claudeGit.kind,
          cwd: claudeGit.cwd,
          registeredCwd,
          root: claudeGit.root,
          commonDir: claudeGit.commonDir,
          branch: claudeGit.branch,
          commit: claudeGit.commit,
          source: 'claude',
          recordedBranch,
        };
      }
    }

    const entriesNewestFirst = await this.fetchTimelineTail(paseo, agent.id);
    const { signals } = extractSignalsFromEntries(entriesNewestFirst, registeredCwd, null);
    const tested = new Set<string>();
    for (const signal of signals) {
      if (signal.tier < 3 || !signal.path) continue;
      const canon = await canonicalizePath(signal.path, pathCache);
      const existingDir = await findExistingDirectory(canon);
      if (!existingDir) continue;
      const key = normalizeComparePath(existingDir);
      if (tested.has(key)) continue;
      tested.add(key);
      if (tested.size > 3) break;
      const found = await inspectGit(existingDir, pathCache).catch(() => null);
      if (found && found.kind !== 'directory') {
        const recordedBranch = this.computeRecordedBranch({
          agent,
          resolvedRoot: found.root,
          liveBranch: found.branch,
          claudeState: null,
          claudeMatchedRoot: null,
          timelineBranch: null,
        });
        return {
          kind: found.kind,
          cwd: found.cwd,
          registeredCwd,
          root: found.root,
          commonDir: found.commonDir,
          branch: found.branch,
          commit: found.commit,
          source: 'timeline',
          recordedBranch,
        };
      }
    }

    return { kind: 'directory', cwd: registeredCwd, registeredCwd };
  }

  async isWorktreeIdle(
    paseo: SessionClient,
    input: SessionTarget,
    targetRoot: string,
    targetCommonDir: string,
  ): Promise<boolean> {
    const pathCache = new Map<string, string>();
    const canonTargetRoot = await canonicalizePath(targetRoot, pathCache);
    const canonCommonDir = await canonicalizePath(targetCommonDir, pathCache);

    let cursor: string | undefined;
    do {
      const result = await paseo.agents.list({
        scope: 'active',
        includeBackground: true,
        page: { limit: 200, cursor },
      });

      for (const { agent } of result.entries) {
        if (!isWorkingAgent(agent)) continue;
        if (agent.id === input.agentId) return false;

        const otherCwd = await canonicalizePath(agent.cwd, pathCache);
        let relevant =
          agent.workspaceId === input.workspaceId ||
          isSameOrInside(otherCwd, canonTargetRoot) ||
          isSameOrInside(canonTargetRoot, otherCwd);

        if (!relevant) {
          const otherBase = await inspectGit(otherCwd, pathCache).catch(() => null);
          if (
            otherBase &&
            otherBase.kind !== 'directory' &&
            isSamePath(otherBase.commonDir, canonCommonDir)
          ) {
            relevant = true;
          }
        }

        if (!relevant) continue;

        try {
          const refreshed = (await paseo.agents.ref(agent.id).refresh())?.agent;
          if (!refreshed || refreshed.archivedAt || !isWorkingAgent(refreshed)) continue;
          const otherResolved = await this.resolve(paseo, refreshed, { pathCache });
          if (otherResolved.kind === 'directory') {
            if (agent.workspaceId === input.workspaceId) return false;
            continue;
          }
          if (isSamePath(otherResolved.root, canonTargetRoot)) {
            return false;
          }
        } catch {
          // Fail closed when we cannot verify an active relevant agent's worktree.
          return false;
        }
      }

      if (!result.pageInfo.hasMore) break;
      if (!result.pageInfo.nextCursor || result.pageInfo.nextCursor === cursor) return false;
      cursor = result.pageInfo.nextCursor;
    } while (cursor);

    const self = (await paseo.agents.ref(input.agentId).refresh())?.agent;
    if (!self || self.workspaceId !== input.workspaceId || self.archivedAt) return false;
    if (isWorkingAgent(self) || !isSwitchableStatus(self.status)) return false;

    const resolvedSelf = await this.resolve(paseo, self, { bypassCache: true, pathCache });
    return resolvedSelf.kind !== 'directory' && isSamePath(resolvedSelf.root, canonTargetRoot);
  }
}
