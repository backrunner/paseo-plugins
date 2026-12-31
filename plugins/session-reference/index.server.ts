import {
  defineAgentTool,
  type PluginServerContext,
  type AgentToolResult,
} from '@getpaseo/plugin/server';
import {
  listSessions,
  listProjects,
  messageSearch,
  pickerRequest,
  prepareSession,
  previewSession,
  readInput,
  searchInput,
  searchSessions,
} from './shared/contracts';
import { RECENT_SESSIONS, scanMessages } from './server/messages';
import {
  listCatalog,
  messageCandidates,
  prepareCatalogItem,
  projectOptions,
  searchCatalog,
} from './server/catalog';
import { History, previewAgentHistory } from './server/history';

async function result(operation: () => Promise<unknown>): Promise<AgentToolResult> {
  try {
    return { text: JSON.stringify(await operation()) };
  } catch (error) {
    return {
      isError: true,
      text: error instanceof Error ? error.message : 'Could not read the referenced history',
    };
  }
}

async function withTimeout<T>(
  parent: AbortSignal,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parent.aborted) {
    controller.abort();
  } else {
    parent.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', onParentAbort);
  }
}

export default function contribute(server: PluginServerContext) {
  const lifetime = new AbortController();
  const read = defineAgentTool({
    name: 'session_reference_read',
    title: 'Read Session Reference',
    description:
      'Read a Session Reference attachment on demand. Start with `overview` (verbatim initial request and recent excerpts, not a summary). Use `page` with `beforeSeq` (`nextBeforeSeq` from a prior call) for older history, and `entry` with `entrySeq` and `offset` for chunked full text of long items. Only history up to the referenced cutoff is readable. Verify current workspace files and user requirements before acting.',
    input: readInput,
    execute: (input, { paseo, signal }) => result(() => new History(paseo, signal).read(input)),
  });
  const search = defineAgentTool({
    name: 'session_reference_search',
    title: 'Search Session Reference',
    description:
      'Search a referenced conversation for literal case-insensitive text. Each call scans at most 300 timeline items and returns at most 10 excerpts. Continue scanning older items with `beforeSeq` set to the returned `nextBeforeSeq` when non-null; zero matches in a partial scan does not prove absence. Tool calls and results are opt-in via `includeTools`. Use `session_reference_read` (`view: "entry"`) for surrounding context.',
    input: searchInput,
    execute: (input, { paseo, signal }) => result(() => new History(paseo, signal).search(input)),
  });

  server.handle(pickerRequest, ({ query }) => ({ query }));
  server.handle(searchSessions, ({ query, ...context }, { paseo }) =>
    withTimeout(lifetime.signal, 20000, (signal) => searchCatalog(paseo, query, signal, context)),
  );
  server.handle(listSessions, (input, { paseo }) =>
    withTimeout(lifetime.signal, 15000, (signal) => listCatalog(paseo, input, signal)),
  );
  server.handle(listProjects, (input, { paseo }) =>
    withTimeout(lifetime.signal, 15000, (signal) => projectOptions(paseo, input, signal)),
  );
  if (messageSearch) {
    server.handle(messageSearch, async ({ query, deep, ...scope }, { paseo, signal, push }) => {
      // One extra candidate tells the browser when to offer a full search.
      const sessions = await messageCandidates(
        paseo,
        deep ? scope : { ...scope, limit: RECENT_SESSIONS + 1 },
        signal,
      );
      await scanMessages(paseo, sessions, query, deep, signal, push);
    });
  }
  server.handle(prepareSession, ({ agentId }, { paseo }) =>
    withTimeout(lifetime.signal, 15000, (signal) => prepareCatalogItem(paseo, agentId, signal)),
  );
  server.handle(previewSession, ({ agentId }, { paseo }) =>
    withTimeout(lifetime.signal, 15000, (signal) => previewAgentHistory(paseo, agentId, signal)),
  );

  const remove = server.addHook('agent.open.before', async ({ request }) => {
    if (request.purpose === 'history') return;
    const capabilities = (
      request as {
        capabilities?: {
          tools?: boolean;
          disabledTools?: readonly string[];
        };
      }
    ).capabilities;
    if (capabilities?.tools === false) return;
    const disabled = capabilities?.disabledTools ?? [];
    const toAdd = [read, search].filter(
      (tool) => !disabled.includes(tool.name) && !request.tools.some((t) => t.name === tool.name),
    );
    if (toAdd.length === 0) return;
    return { ...request, tools: [...request.tools, ...toAdd] };
  });
  return () => {
    lifetime.abort();
    remove();
  };
}
