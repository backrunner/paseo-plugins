import {
  type PluginClientContext,
  type PluginComposer,
  type PluginComposerPillItemProps,
  type ProjectRef,
  type WorkspaceRef,
  useNewWorkspace,
  useProject,
  useProjects,
  useWorkspace,
} from '@getpaseo/plugin/client';
import { useEffect } from 'react';
import type { WorkspaceContext } from '../shared/contracts';
import { messages } from './messages';
import { workspaceFromRoute } from './web';

// Scoped to one installation. Paseo gives IDs to visible agent pill items, but
// gives the toolbar only a composer handle. Match handles at search time so
// split panes never inherit the last tab that happened to render.
export function createWorkspaceLookup(client: PluginClientContext) {
  const visible = new Set<{ workspaceId: string; agentId: string; cwd?: string }>();
  let hostId = '';
  let projectDirectory: string | undefined;

  function SelectedProject({ project }: { project: ProjectRef }) {
    const root = useProject(project, (value) => value.rootPath);
    useEffect(() => {
      projectDirectory = root ?? undefined;
      return () => {
        projectDirectory = undefined;
      };
    }, [root]);
    return null;
  }

  function NewWorkspace() {
    const { host, project } = useNewWorkspace();
    const [ref] = useProjects({
      hosts: [host.id],
      where: (item) => item.ref.id === project?.id,
    });
    return ref ? <SelectedProject project={ref} /> : null;
  }

  const removeSetup =
    typeof client.addNewWorkspaceItem === 'function' &&
    typeof useNewWorkspace === 'function' &&
    typeof useProjects === 'function' &&
    typeof useProject === 'function'
      ? client.addNewWorkspaceItem({ id: 'reference-project', Component: NewWorkspace })
      : undefined;

  function VisibleAgent({ workspaceId, agentId, host }: PluginComposerPillItemProps) {
    const cwd = useWorkspace(workspaceId, (workspace) => workspace.directory);
    useEffect(() => {
      hostId = host.id;
      const tab = { workspaceId, agentId, cwd: cwd || undefined };
      visible.add(tab);
      return () => {
        visible.delete(tab);
      };
    }, [workspaceId, agentId, cwd, host.id]);
    return null;
  }

  const remove =
    typeof client.addComposerPillItem === 'function' &&
    typeof client.composers === 'function' &&
    typeof useWorkspace === 'function'
      ? client.addComposerPillItem({
          id: 'reference-context',
          title: messages.message('composerTitle'),
          Component: VisibleAgent,
        })
      : undefined;

  // Native draft composers have neither an agent ID nor a web route. Only
  // use the layout when a single workspace on this host has a focused draft.
  function draftWorkspace(candidates: readonly WorkspaceRef[]) {
    if (typeof client.workspaceLayout !== 'function') return;
    let match: string | undefined;
    for (const ref of candidates) {
      if (ref.hostId !== hostId) continue;
      const { tabs, focusedTabId } = client.workspaceLayout(ref.id).get();
      if (!tabs.some((tab) => tab.id === focusedTabId && tab.panelId === 'paseo/draft')) continue;
      if (match) return;
      match = ref.id;
    }
    return match;
  }

  function lookup(composer?: PluginComposer, drafts?: readonly WorkspaceRef[]): WorkspaceContext {
    if (composer?.context === 'new-workspace')
      return projectDirectory ? { cwd: projectDirectory } : {};
    const target = composer ?? client.composers?.({ focused: true })[0];
    if (target?.context === 'agent' && client.composers) {
      for (const tab of visible) {
        if (client.composers({ agentId: tab.agentId })[0] === target) {
          return { workspaceId: tab.workspaceId, cwd: tab.cwd, excludeAgentId: tab.agentId };
        }
      }
    }

    const workspaceId =
      workspaceFromRoute(hostId) ??
      (target?.context === 'draft' && drafts ? draftWorkspace(drafts) : undefined);
    if (!workspaceId) return !target && projectDirectory ? { cwd: projectDirectory } : {};
    if (target?.context === 'agent' && typeof client.workspaceLayout === 'function') {
      const layout = client.workspaceLayout(workspaceId).get();
      const tab = layout.tabs.find((tab) => tab.id === layout.focusedTabId);
      const id = tab?.params.agentId;
      if (typeof id === 'string' && client.composers?.({ agentId: id })[0] === target) {
        return { workspaceId, excludeAgentId: id };
      }
    }
    return { workspaceId };
  }

  return {
    lookup,
    bindHost(id: string) {
      hostId = id;
    },
    dispose() {
      remove?.();
      removeSetup?.();
      visible.clear();
    },
  };
}
