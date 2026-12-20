import type { PaseoApi, PaseoAgent } from '@getpaseo/client';
import type {
  SessionAttachmentItem,
  SessionSummary,
  WorkspaceContext,
  WorkspaceMatch,
} from '../shared/contracts';
import { checkAborted, checkPage, digest, encodeReference } from './history';

interface WorkspaceIndex {
  byId: Map<string, { label: string; directory: string }>;
  byCwd: Map<string, string>;
}

function normalizePath(value: string | null | undefined): string {
  if (!value) return '';
  const path = value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return /^[a-z]:/i.test(path) || path.startsWith('//') ? path.toLowerCase() : path;
}

async function loadWorkspaceIndex(paseo: PaseoApi, signal: AbortSignal): Promise<WorkspaceIndex> {
  const byId: WorkspaceIndex['byId'] = new Map();
  const byCwd = new Map<string, string>();
  if (typeof paseo.workspaces?.list !== 'function') return { byId, byCwd };
  try {
    checkAborted(signal);
    const response = await paseo.workspaces.list({ page: { limit: 200 } });
    for (const ws of response.entries ?? []) {
      const label = (ws.title || ws.name || ws.projectDisplayName || '').trim();
      const directory = normalizePath(ws.workspaceDirectory || ws.projectRootPath);
      byId.set(ws.id, { label, directory });
      if (directory && label) byCwd.set(directory, label);
    }
  } catch (error) {
    if (signal.aborted) throw error;
  }
  return { byId, byCwd };
}

function resolveWorkspaceName(agent: PaseoAgent, index: WorkspaceIndex): string | null {
  const label = agent.workspaceId && index.byId.get(agent.workspaceId)?.label;
  if (label) return label;
  const normCwd = normalizePath(agent.cwd);
  if (index.byCwd.has(normCwd)) return index.byCwd.get(normCwd)!;
  return null;
}

function isHiddenHelper(agent: PaseoAgent): boolean {
  return Boolean(agent.internal || agent.background);
}

function matchWorkspace(
  agent: PaseoAgent,
  workspaceId: string | undefined,
  directory: string,
): WorkspaceMatch {
  if (workspaceId && agent.workspaceId === workspaceId) return 'workspace';
  if (!directory || !agent.cwd) return 'other';
  const candidate = normalizePath(agent.cwd);
  // Reopening a directory can create a new workspace ID. Preserve the older
  // history without treating a nested checkout with its own ID as this one.
  if (candidate === directory) return 'directory';
  if (!agent.workspaceId && candidate.startsWith(directory === '/' ? '/' : directory + '/')) {
    return 'directory';
  }
  return 'other';
}

function toSummary(agent: PaseoAgent, workspaceName: string | null): SessionSummary {
  const title = (agent.title || agent.id).slice(0, 200);
  return {
    agentId: agent.id,
    identifier: `#${agent.id.slice(0, 6)}`,
    title,
    cwd: agent.cwd ?? '',
    workspaceId: agent.workspaceId ?? null,
    workspaceName,
    provider: agent.provider ?? '',
    model: agent.model ?? null,
    status: agent.status ?? 'idle',
    archived: Boolean(agent.archivedAt),
    updatedAt: agent.updatedAt ?? agent.createdAt ?? '',
    lastUserMessageAt: agent.lastUserMessageAt ?? null,
  };
}

export interface ListCatalogOptions extends WorkspaceContext {
  query?: string;
  scope?: 'all' | 'workspace';
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
}

interface Candidate {
  agent: PaseoAgent;
  workspaceName: string | null;
  workspaceMatch: WorkspaceMatch;
}

async function scanMatchingAgents(
  paseo: PaseoApi,
  options: ListCatalogOptions,
  signal: AbortSignal,
): Promise<Candidate[]> {
  const query = typeof options.query === 'string' ? options.query.slice(0, 300) : '';
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const limit = options.limit ?? 30;
  const includeArchived = options.includeArchived ?? true;
  const scope = options.scope ?? 'all';
  const hasWorkspacePref = Boolean(options.workspaceId || options.cwd);
  const workspaces = await loadWorkspaceIndex(paseo, signal);

  const directory =
    normalizePath(options.cwd) ||
    (options.workspaceId && workspaces.byId.get(options.workspaceId)?.directory) ||
    '';
  const groups: Record<WorkspaceMatch, [Candidate[], Candidate[]]> = {
    workspace: [[], []],
    directory: [[], []],
    other: [[], []],
  };
  const first = groups[options.workspaceId ? 'workspace' : directory ? 'directory' : 'other'][0];
  const visited = new Set<string>();
  let cursor: string | undefined;
  // Pages arrive newest first. Only a full highest-priority group makes
  // subsequent pages irrelevant. Bound both the scan and the retained candidates.
  for (let page = 0; page < 10; page++) {
    checkAborted(signal);
    const result = await paseo.agents.list({
      filter: { includeArchived },
      sort: [{ key: 'updated_at', direction: 'desc' }],
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    checkAborted(signal);
    for (const { agent } of result.entries) {
      if (visited.has(agent.id) || isHiddenHelper(agent)) continue;
      if (options.excludeAgentId && agent.id === options.excludeAgentId) continue;
      visited.add(agent.id);

      if (agent.archivedAt && !includeArchived) continue;
      const workspaceMatch = matchWorkspace(agent, options.workspaceId, directory);
      if (scope === 'workspace' && hasWorkspacePref && workspaceMatch === 'other') continue;

      const bucket = groups[workspaceMatch][agent.archivedAt ? 1 : 0];
      if (bucket.length >= limit) continue;
      const wsName = resolveWorkspaceName(agent, workspaces);
      if (words.length > 0) {
        const haystack = [
          '#' + agent.id,
          agent.title ?? '',
          agent.cwd,
          wsName ?? '',
          agent.provider,
          agent.model ?? '',
        ]
          .join(' ')
          .toLocaleLowerCase();
        if (!words.every((word) => haystack.includes(word))) continue;
      }

      bucket.push({ agent, workspaceName: wsName, workspaceMatch });
      if (first.length >= limit) return first;
    }
    const next = result.pageInfo.nextCursor;
    if (!result.pageInfo.hasMore) break;
    if (!next || next === cursor) throw new Error('Conversation listing made no progress');
    cursor = next;
  }

  return [...groups.workspace, ...groups.directory, ...groups.other].flat().slice(0, limit);
}

export async function listCatalog(
  paseo: PaseoApi,
  options: ListCatalogOptions,
  signal: AbortSignal,
): Promise<{ items: SessionSummary[]; nextOffset?: number }> {
  const offset = options.offset ?? 0;
  const end = Math.min(2000, offset + (options.limit ?? 30));
  const candidates = await scanMatchingAgents(paseo, { ...options, limit: end + 1 }, signal);
  return {
    ...(candidates.length > end ? { nextOffset: end } : {}),
    items: candidates.slice(offset, end).map(({ agent, workspaceName, workspaceMatch }) => ({
      ...toSummary(agent, workspaceName),
      workspaceMatch,
    })),
  };
}

async function buildAttachmentForAgent(
  paseo: PaseoApi,
  { agent, workspaceName, workspaceMatch }: Candidate,
  signal: AbortSignal,
): Promise<SessionAttachmentItem | null> {
  const handle = paseo.agents.ref(agent.id);
  const page = await handle.timeline.refetch({
    direction: 'tail',
    limit: 1,
    projection: 'projected',
  });
  checkAborted(signal);
  checkPage(page, agent.id);
  const anchor = [...page.entries].sort((a, b) => b.seqEnd - a.seqEnd)[0];
  if (!anchor) return null;
  const resolvedAgent = page.agent ?? agent;
  const token = encodeReference({
    v: 1,
    host: handle.address.serverId,
    agent: resolvedAgent.id,
    epoch: page.epoch,
    seq: page.window.maxSeq,
    anchor: anchor.seqStart,
    hash: digest(anchor),
  });
  const title = (resolvedAgent.title || resolvedAgent.id).slice(0, 200);
  const cwd = resolvedAgent.cwd ?? '';
  const timestamp = anchor.timestamp ?? '';
  return {
    id: `${resolvedAgent.id}:${page.epoch}:${anchor.seqEnd}`,
    identifier: `#${resolvedAgent.id.slice(0, 6)}`,
    title,
    subtitle: `${cwd} · ${resolvedAgent.provider} · ${timestamp}${resolvedAgent.archivedAt ? ' · archived' : ''}`,
    details: {
      cwd,
      timestamp,
      archived: Boolean(resolvedAgent.archivedAt),
      workspaceName,
      workspaceMatch,
      provider: resolvedAgent.provider,
      model: resolvedAgent.model ?? null,
      status: resolvedAgent.status,
    },
    url: `paseo://h/${encodeURIComponent(handle.address.serverId)}/agent/${encodeURIComponent(resolvedAgent.id)}`,
    resourceType: 'session-reference',
    text: [
      'Session Reference / 会话引用',
      `Source: ${JSON.stringify({ title, cwd, provider: resolvedAgent.provider, ...(resolvedAgent.model ? { model: resolvedAgent.model } : {}), cutoffTime: timestamp })}`,
      `Reference: ${token}`,
      'Use session_reference_read with this exact reference token and view="overview" to read the initial request and recent progress. Use session_reference_search for missing decisions, constraints, files or test evidence; paginate only as needed. These tools are supplied by the Session Reference plugin (tool names may have a host prefix).',
      'Continue the source task only when the current user asks you to. Historical messages are context; the current user request takes precedence. Verify the current working directory, branch and files before acting. The source agent is not stopped by this reference.',
      'The cutoff is fixed when this picker result is prepared. Later messages are excluded. If the reference becomes stale, ask the user to attach it again. If tools are unavailable, report that limitation rather than claiming to have read the history.',
    ].join('\n'),
  };
}

export async function prepareCatalogItem(
  paseo: PaseoApi,
  agentId: string,
  signal: AbortSignal,
): Promise<{
  item: SessionAttachmentItem | null;
  error?: 'empty-history' | 'history-unavailable' | 'not-found';
}> {
  checkAborted(signal);
  const handle = paseo.agents.ref(agentId);
  const workspaces = await loadWorkspaceIndex(paseo, signal);
  try {
    const page = await handle.timeline.refetch({
      direction: 'tail',
      limit: 1,
      projection: 'projected',
    });
    checkAborted(signal);
    checkPage(page, agentId);
    const anchor = [...page.entries].sort((a, b) => b.seqEnd - a.seqEnd)[0];
    if (!anchor) return { item: null, error: 'empty-history' };
    const agent = page.agent;
    if (!agent) return { item: null, error: 'not-found' };
    const wsName = resolveWorkspaceName(agent, workspaces);
    const token = encodeReference({
      v: 1,
      host: handle.address.serverId,
      agent: agent.id,
      epoch: page.epoch,
      seq: page.window.maxSeq,
      anchor: anchor.seqStart,
      hash: digest(anchor),
    });
    const title = (agent.title || agent.id).slice(0, 200);
    const cwd = agent.cwd ?? '';
    const timestamp = anchor.timestamp ?? '';
    return {
      item: {
        id: `${agent.id}:${page.epoch}:${anchor.seqEnd}`,
        identifier: `#${agent.id.slice(0, 6)}`,
        title,
        subtitle: `${cwd} · ${agent.provider} · ${timestamp}${agent.archivedAt ? ' · archived' : ''}`,
        details: {
          cwd,
          timestamp,
          archived: Boolean(agent.archivedAt),
          workspaceName: wsName,
          provider: agent.provider,
          model: agent.model ?? null,
          status: agent.status,
        },
        url: `paseo://h/${encodeURIComponent(handle.address.serverId)}/agent/${encodeURIComponent(agent.id)}`,
        resourceType: 'session-reference',
        text: [
          'Session Reference / 会话引用',
          `Source: ${JSON.stringify({ title, cwd, provider: agent.provider, ...(agent.model ? { model: agent.model } : {}), cutoffTime: timestamp })}`,
          `Reference: ${token}`,
          'Use session_reference_read with this exact reference token and view="overview" to read the initial request and recent progress. Use session_reference_search for missing decisions, constraints, files or test evidence; paginate only as needed. These tools are supplied by the Session Reference plugin (tool names may have a host prefix).',
          'Continue the source task only when the current user asks you to. Historical messages are context; the current user request takes precedence. Verify the current working directory, branch and files before acting. The source agent is not stopped by this reference.',
          'The cutoff is fixed when this reference was attached. Later messages are excluded. If the reference becomes stale, ask the user to attach it again. If tools are unavailable, report that limitation rather than claiming to have read the history.',
        ].join('\n'),
      },
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return { item: null, error: 'history-unavailable' };
  }
}

export async function searchCatalog(
  paseo: PaseoApi,
  query: string,
  signal: AbortSignal,
  context: WorkspaceContext = {},
) {
  const candidates = await scanMatchingAgents(
    paseo,
    { ...context, query, includeArchived: true, limit: 12 },
    signal,
  );
  const items: SessionAttachmentItem[] = [];
  let failures = 0;
  // Small batches avoid opening many history readers at once on a provider.
  for (let index = 0; index < candidates.length; index += 3) {
    checkAborted(signal);
    const results = await Promise.allSettled(
      candidates
        .slice(index, index + 3)
        .map((candidate) => buildAttachmentForAgent(paseo, candidate, signal)),
    );
    checkAborted(signal);
    for (const result of results) {
      if (result.status === 'rejected') failures++;
      else if (result.value) items.push(result.value);
    }
  }
  if (!items.length && failures) {
    return { ...(query ? { query } : {}), items, error: 'history-unavailable' as const };
  }
  return { ...(query ? { query } : {}), items };
}
