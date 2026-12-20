import type { PaseoApi, PaseoAgent } from '@getpaseo/client';
import type { SessionAttachmentItem, SessionSummary } from '../shared/contracts';
import { checkAborted, checkPage, digest, encodeReference } from './history';

interface WorkspaceIndex {
  byId: Map<string, string>;
  byCwd: Map<string, string>;
}

function normalizePath(value: string | null | undefined): string {
  return typeof value === 'string' ? value.replace(/\\/g, '/').replace(/\/+$/, '') : '';
}

async function loadWorkspaceIndex(paseo: PaseoApi, signal: AbortSignal): Promise<WorkspaceIndex> {
  const byId = new Map<string, string>();
  const byCwd = new Map<string, string>();
  if (typeof paseo.workspaces?.list !== 'function') return { byId, byCwd };
  try {
    checkAborted(signal);
    const response = await paseo.workspaces.list({ page: { limit: 200 } });
    for (const ws of response.entries ?? []) {
      const label = (ws.title || ws.name || ws.projectDisplayName || '').trim();
      if (!label) continue;
      byId.set(ws.id, label);
      const dir = ws.workspaceDirectory || ws.projectRootPath;
      if (dir) byCwd.set(normalizePath(dir), label);
    }
  } catch (error) {
    if (signal.aborted) throw error;
  }
  return { byId, byCwd };
}

function resolveWorkspaceName(agent: PaseoAgent, index: WorkspaceIndex): string | null {
  const wsId = (agent as { workspaceId?: string | null }).workspaceId ?? null;
  if (wsId && index.byId.has(wsId)) return index.byId.get(wsId)!;
  const normCwd = normalizePath(agent.cwd);
  if (index.byCwd.has(normCwd)) return index.byCwd.get(normCwd)!;
  return null;
}

function isHiddenHelper(agent: PaseoAgent): boolean {
  return Boolean(agent.internal || (agent as { background?: boolean }).background);
}

function matchesWorkspacePreference(
  agent: PaseoAgent,
  workspaceId?: string,
  cwd?: string,
): boolean {
  const agentWsId = (agent as { workspaceId?: string | null }).workspaceId ?? null;
  if (workspaceId && agentWsId && agentWsId === workspaceId) return true;
  if (cwd) {
    const target = normalizePath(cwd);
    const candidate = normalizePath(agent.cwd);
    if (target && (candidate === target || candidate.startsWith(`${target}/`))) return true;
  }
  return false;
}

function toSummary(agent: PaseoAgent, workspaceName: string | null): SessionSummary {
  const title = (agent.title || agent.id).slice(0, 200);
  return {
    agentId: agent.id,
    identifier: `#${agent.id.slice(0, 6)}`,
    title,
    cwd: agent.cwd ?? '',
    workspaceId: (agent as { workspaceId?: string | null }).workspaceId ?? null,
    workspaceName,
    provider: agent.provider ?? '',
    model: agent.model ?? null,
    status: agent.status ?? 'idle',
    archived: Boolean(agent.archivedAt),
    updatedAt: agent.updatedAt ?? agent.createdAt ?? '',
    lastUserMessageAt: agent.lastUserMessageAt ?? null,
  };
}

export interface ListCatalogOptions {
  query?: string;
  workspaceId?: string;
  cwd?: string;
  scope?: 'all' | 'workspace';
  includeArchived?: boolean;
  excludeAgentId?: string;
  limit?: number;
}

async function scanMatchingAgents(
  paseo: PaseoApi,
  options: ListCatalogOptions,
  signal: AbortSignal,
): Promise<{ agents: PaseoAgent[]; workspaces: WorkspaceIndex }> {
  const query = typeof options.query === 'string' ? options.query.slice(0, 300) : '';
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const limit = options.limit ?? 30;
  const includeArchived = options.includeArchived ?? true;
  const scope = options.scope ?? 'all';
  const hasWorkspacePref = Boolean(options.workspaceId || options.cwd);
  const workspaces = await loadWorkspaceIndex(paseo, signal);

  const matched: { agent: PaseoAgent; tier: number; order: number }[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined;
  let order = 0;

  // Scan up to 2,000 recent agents. When ranking preferences or active-first ordering apply,
  // gather enough candidates so preferred or active entries are not crowded out by older ones.
  const collectTarget = Math.min(200, Math.max(limit * 3, 40));

  for (let page = 0; page < 10 && matched.length < collectTarget; page++) {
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

      const inWorkspace = hasWorkspacePref
        ? matchesWorkspacePreference(agent, options.workspaceId, options.cwd)
        : false;
      if (scope === 'workspace' && hasWorkspacePref && !inWorkspace) continue;

      const wsName = resolveWorkspaceName(agent, workspaces);
      if (words.length > 0) {
        const haystack = [
          agent.id,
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

      const archived = Boolean(agent.archivedAt);
      const tier = (archived ? 2 : 0) + (hasWorkspacePref ? (inWorkspace ? 0 : 1) : 0);
      matched.push({ agent, tier, order: order++ });
      if (matched.length >= collectTarget) break;
    }
    const next = result.pageInfo.nextCursor;
    if (!result.pageInfo.hasMore) break;
    if (!next || next === cursor) throw new Error('Conversation listing made no progress');
    cursor = next;
  }

  matched.sort((a, b) => a.tier - b.tier || a.order - b.order);
  return {
    agents: matched.slice(0, limit).map((entry) => entry.agent),
    workspaces,
  };
}

export async function listCatalog(
  paseo: PaseoApi,
  options: ListCatalogOptions,
  signal: AbortSignal,
): Promise<{ items: SessionSummary[] }> {
  const { agents, workspaces } = await scanMatchingAgents(paseo, options, signal);
  return {
    items: agents.map((agent) => toSummary(agent, resolveWorkspaceName(agent, workspaces))),
  };
}

async function buildAttachmentForAgent(
  paseo: PaseoApi,
  agent: PaseoAgent,
  workspaceName: string | null,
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

export async function searchCatalog(paseo: PaseoApi, query: string, signal: AbortSignal) {
  const { agents: candidates, workspaces } = await scanMatchingAgents(
    paseo,
    { query, includeArchived: true, limit: 12 },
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
        .map((agent) =>
          buildAttachmentForAgent(paseo, agent, resolveWorkspaceName(agent, workspaces), signal),
        ),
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
