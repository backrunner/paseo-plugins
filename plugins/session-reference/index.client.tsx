import { defineAttachmentSource } from '@getpaseo/plugin';
import type { PluginClientContext } from '@getpaseo/plugin/client';
import { Combobox } from '@getpaseo/plugin/client/ui';
import { SessionReferenceBrowser } from './client/browser';
import { SessionReferenceComposerItem, supportsBrowserModal } from './client/composer';
import { messages } from './client/messages';
import { SOURCE_ID, presentSession, toAttachmentItem } from './client/presentation';
import { createWorkspaceLookup } from './client/workspace';
import { pickerRequest, searchSessions } from './shared/contracts';

const BROWSER_SCREEN_ID = 'browser';

function buildBrowserParams(input: {
  targetAgentId?: string;
  workspaceId?: string;
  projectId?: string;
  cwd?: string;
  query?: string;
}): Record<string, string> {
  const params: Record<string, string> = {};
  if (input.targetAgentId) params.targetAgentId = input.targetAgentId;
  if (input.workspaceId) params.workspaceId = input.workspaceId;
  if (input.projectId) params.projectId = input.projectId;
  if (input.cwd) params.cwd = input.cwd;
  if (input.query) params.query = input.query;
  return params;
}

export default function contribute(client: PluginClientContext) {
  const workspace = createWorkspaceLookup(client);
  const cleanups: (() => void)[] = [workspace.dispose];

  const formatResults = searchSessions.output.transform(({ items, error, query }) => {
    if (error === 'history-unavailable') {
      throw new Error(client.i18n.t(messages, 'historyUnavailable'));
    }
    const locale = client.i18n?.locale ?? 'en';
    const now = Date.now();
    return {
      items: items.map((item) => toAttachmentItem(presentSession(item, locale, now, query))),
    };
  });
  const search =
    typeof client.rpc === 'function' && typeof client.composers === 'function'
      ? {
          ...pickerRequest,
          output: pickerRequest.output
            .transform(async ({ query }) =>
              client.rpc(searchSessions, { query, ...workspace.lookup() }),
            )
            .pipe(formatResults),
        }
      : { ...searchSessions, output: formatResults };

  cleanups.push(
    client.addAttachmentSource(
      defineAttachmentSource({
        id: SOURCE_ID,
        title: messages.message('title'),
        pickerTitle: messages.message('picker'),
        searchPlaceholder: messages.message('search'),
        icon: 'MessagesSquare',
        search,
      }),
    ),
  );

  const hasCombobox =
    typeof Combobox === 'function' || (typeof Combobox === 'object' && Combobox !== null);
  if (typeof client.addComposerItem === 'function' && (hasCombobox || supportsBrowserModal)) {
    cleanups.push(
      client.addComposerItem({
        id: 'session-reference',
        Component: (props) => <SessionReferenceComposerItem {...props} workspace={workspace} />,
      }),
    );
  }

  if (typeof client.addScreen === 'function') {
    cleanups.push(
      client.addScreen({
        id: BROWSER_SCREEN_ID,
        title: messages.message('browserTitle'),
        Component: SessionReferenceBrowser,
      }),
    );
  }

  if (typeof client.addCommandCenterItem === 'function') {
    cleanups.push(
      client.addCommandCenterItem({
        id: 'browse-agent',
        title: messages.message('commandBrowse'),
        icon: 'MessagesSquare',
        context: 'agent',
        keywords: ['session', 'reference', 'conversation', 'history', 'handoff', '引用', '会话'],
        onSelect({ agent, workspace, openScreen }) {
          openScreen({
            screenId: BROWSER_SCREEN_ID,
            params: buildBrowserParams({
              targetAgentId: agent?.id,
              workspaceId: workspace?.id,
              projectId: workspace?.projectId,
              cwd: workspace?.directory,
            }),
          });
        },
      }),
    );
    cleanups.push(
      client.addCommandCenterItem({
        id: 'browse-workspace',
        title: messages.message('commandBrowseWorkspace'),
        icon: 'MessagesSquare',
        context: 'workspace',
        keywords: ['session', 'reference', 'conversation', 'history', '引用', '会话'],
        onSelect({ workspace, openScreen }) {
          openScreen({
            screenId: BROWSER_SCREEN_ID,
            params: buildBrowserParams({
              workspaceId: workspace?.id,
              projectId: workspace?.projectId,
              cwd: workspace?.directory,
            }),
          });
        },
      }),
    );
  }

  if (typeof client.addSlashCommand === 'function') {
    cleanups.push(
      client.addSlashCommand({
        name: 'ref',
        description: messages.message('slashDescription'),
        argumentHint: messages.message('slashHint'),
        context: 'agent',
        onSubmit({ args, agent, workspace, openScreen }) {
          openScreen({
            screenId: BROWSER_SCREEN_ID,
            params: buildBrowserParams({
              targetAgentId: agent?.id,
              workspaceId: workspace?.id,
              projectId: workspace?.projectId,
              cwd: workspace?.directory,
              query: args,
            }),
          });
        },
      }),
    );
  }

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i--) {
      cleanups[i]!();
    }
  };
}
