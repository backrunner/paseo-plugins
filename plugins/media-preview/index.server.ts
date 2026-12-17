import type { PluginHandlerContext, PluginServerContext } from '@getpaseo/plugin/server';
import { readMediaChunk, statMediaFile, type WorkspaceDirResolver } from './server/reader';
import { readMediaChunkRpc, statMediaRpc } from './shared/rpc';

function createWorkspaceDirResolver(paseo: PluginHandlerContext['paseo']): WorkspaceDirResolver {
  return async (workspaceId) => {
    const ref = paseo.workspaces.ref(workspaceId);
    const cached = ref.directory;
    if (cached) return cached;
    const workspace = await ref.refresh();
    return workspace?.workspaceDirectory ?? ref.directory ?? null;
  };
}

export default function contribute(server: PluginServerContext) {
  server.handle(statMediaRpc, (input, { paseo }) =>
    statMediaFile(input, createWorkspaceDirResolver(paseo)),
  );
  server.handle(readMediaChunkRpc, (input, { paseo }) =>
    readMediaChunk(input, createWorkspaceDirResolver(paseo)),
  );
  return () => {};
}
