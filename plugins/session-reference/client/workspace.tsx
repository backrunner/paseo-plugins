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
  const visible = new Set<WorkspaceContext & { agentId: string }>();
  let hostId = '';
  let newProject: WorkspaceContext | undefined;

  function SelectedProject({ project }: { project: ProjectRef }) {
    const root = useProject(project, (value) => value.rootPath);
    useEffect(() => {
      newProject = { projectId: project.id, cwd: root ?? undefined };
      return () => {
        newProject = undefined;
      };
    }, [project.id, root]);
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
    const projectId = useWorkspace(workspaceId, (workspace) => workspace.projectId);
    useEffect(() => {
      hostId = host.id;
      const tab = {
        workspaceId,
        agentId,
        cwd: cwd || undefined,
        projectId: projectId || undefined,
      };
      visible.add(tab);
      return () => {
        visible.delete(tab);
      };
    }, [workspaceId, agentId, cwd, projectId, host.id]);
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
    const target = composer ?? client.composers?.({ focused: true })[0];
    if (target?.context === 'new-workspace') return newProject ?? {};
    if (target?.context === 'agent' && client.composers) {
      for (const tab of visible) {
        if (client.composers({ agentId: tab.agentId })[0] === target) {
          const { agentId, ...context } = tab;
          return { ...context, excludeAgentId: agentId };
        }
      }
    }

    const workspaceId =
      workspaceFromRoute(hostId) ??
      (target?.context === 'draft' && drafts ? draftWorkspace(drafts) : undefined);
    // The composer is a snapshot. The toolbar may still hold the previous
    // snapshot after focus changes, even though the same tab is on screen.
    // Never guess between multiple panes.
    if (target?.context === 'agent') {
      const tabs = [...visible].filter((tab) => !workspaceId || tab.workspaceId === workspaceId);
      if (tabs.length === 1) {
        const { agentId, ...context } = tabs[0]!;
        return { ...context, excludeAgentId: agentId };
      }
    }
    if (!workspaceId) return !target && newProject ? newProject : {};
    if (target?.context === 'agent' && typeof client.workspaceLayout === 'function') {
      const layout = client.workspaceLayout(workspaceId).get();
      const tab = layout.tabs.find((tab) => tab.id === layout.focusedTabId);
      const id = tab?.params.agentId;
      const singlePane = layout.panes?.length === 1 && tab?.panelId === 'paseo/agent';
      if (
        typeof id === 'string' &&
        (singlePane || client.composers?.({ agentId: id })[0] === target)
      ) {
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
