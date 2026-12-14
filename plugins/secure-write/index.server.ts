import { defineAgentTool, type PluginServerContext } from '@getpaseo/plugin/server';
import {
  DEFAULT_CONFIG,
  TIMELINE_KIND,
  listPendingRpc,
  pendingWatch,
  rejectSecretRpc,
  secureWriteSettings,
  secureWriteToolInputSchema,
  submitSecretRpc,
  type PendingRequest,
  type SecureWriteConfig,
  type TimelineItemData,
} from './shared/contracts';
import { SecureWriteBroker } from './server/store';

const AGENT_PROMPT_GUIDANCE =
  'When the user needs to supply sensitive values (API keys, passwords, tokens, certificates) to be written into a local file (such as .env, JSON, YAML, TOML, or a key file), use the `secure_write_file` tool instead of asking the user to paste secrets into chat. Never read back, echo, or inspect secret values written by `secure_write_file`.';

export default function contribute(server: PluginServerContext) {
  let currentConfig: SecureWriteConfig = DEFAULT_CONFIG;
  let lastPaseo: {
    agents: {
      ref(id: string): {
        timeline?: {
          append?: (item: {
            type: 'plugin';
            id: string;
            kind: string;
            version: number;
            data: TimelineItemData;
          }) => Promise<unknown>;
        };
      };
    };
  } | null = null;

  const settings = server.registerSettings(secureWriteSettings);
  const applySettings = (state: { status: string; values?: SecureWriteConfig }) => {
    if (state.status === 'ready' && state.values) {
      currentConfig = state.values;
    }
  };
  void settings
    .read()
    .then(applySettings)
    .catch(() => {});
  const unsubscribeSettings = settings.subscribe(applySettings);

  const sendNotification = async (request: PendingRequest) => {
    if (typeof server.notifications?.send !== 'function') return;
    const fieldsSummary = request.fields.map((f) => f.label).join(', ');
    const title = request.agentTitle
      ? `Secure Write · ${request.agentTitle}`
      : 'Secure Write request';
    const body = `${request.displayPath} (${fieldsSummary})`;
    await server.notifications.send({
      title,
      body,
      key: `secure-write:${request.requestId}`,
      open: { type: 'agent', agentId: request.agentId },
      data: {
        requestId: request.requestId,
        agentId: request.agentId,
        workspaceId: request.workspaceId ?? '',
      },
    });
  };

  const appendTimeline = async (agentId: string, data: TimelineItemData) => {
    const append = lastPaseo?.agents.ref(agentId).timeline?.append;
    if (typeof append !== 'function') return;
    await append({
      type: 'plugin',
      id: `secure-write:${data.requestId}`,
      kind: TIMELINE_KIND,
      version: 1,
      data,
    });
  };

  const broker = new SecureWriteBroker({
    getConfig: () => currentConfig,
    onTimelineUpdate: appendTimeline,
    onNotify: sendNotification,
  });

  const secureWriteTool = defineAgentTool({
    name: 'secure_write_file',
    title: 'Securely write secrets to file',
    description:
      'Prompt the user in a secure Paseo dialog to enter sensitive values (API keys, passwords, tokens, certificates) and write them directly to a local file, completely bypassing the agent context. Entered secret values are NEVER returned to the agent or stored in chat history. Supports four modes: `dotenv` (upsert KEY=VALUE preserving comments and other keys), `json` (upsert dot-path or JSON Pointer keys in a JSON file), `template` (substitute {{fieldId}} placeholders in a full file template shown to the user), and `raw` (write a single secret as the entire file). After a successful write, do NOT read back or print the written secret values.',
    input: secureWriteToolInputSchema,
    async execute(input, { agent, paseo, signal }) {
      lastPaseo = paseo;
      return broker.requestWrite(input, { agent, signal });
    },
  });

  server.handle(pendingWatch, (_input, { push, signal }) => {
    let chain = Promise.resolve();
    const enqueue = (requests: PendingRequest[]) => {
      if (signal.aborted) return;
      chain = chain
        .then(() => {
          if (signal.aborted) return;
          return push({ type: 'snapshot', requests });
        })
        .catch(() => {});
    };
    const unsubscribe = broker.subscribe(enqueue);
    signal.addEventListener(
      'abort',
      () => {
        unsubscribe();
      },
      { once: true },
    );
  });

  server.handle(listPendingRpc, () => ({
    requests: broker.listPending(),
  }));

  server.handle(submitSecretRpc, (input) => broker.submit(input));

  server.handle(rejectSecretRpc, ({ requestId }) => broker.reject(requestId));

  const removeHook = server.addHook('agent.open.before', async ({ request }, { paseo }) => {
    lastPaseo = paseo;
    if (request.purpose === 'history') return;
    if (request.background && !currentConfig.allowBackgroundAgents) return;
    const capabilities = (
      request as {
        capabilities?: {
          tools?: boolean;
          disabledTools?: readonly string[];
          appendSystemPrompt?: boolean;
        };
      }
    ).capabilities;
    const canAttachTool =
      capabilities?.tools !== false && !capabilities?.disabledTools?.includes('secure_write_file');
    if (!canAttachTool) return;

    const canAppendPrompt = capabilities?.appendSystemPrompt !== false;
    const existingTools = request.tools.some((t) => t.name === 'secure_write_file')
      ? request.tools
      : [...request.tools, secureWriteTool];
    const existingPrompts = request.appendSystemPrompt ?? [];
    const nextPrompts = existingPrompts.includes(AGENT_PROMPT_GUIDANCE)
      ? existingPrompts
      : [...existingPrompts, AGENT_PROMPT_GUIDANCE];

    return {
      ...request,
      tools: existingTools,
      ...(canAppendPrompt ? { appendSystemPrompt: nextPrompts } : {}),
    };
  });

  return () => {
    removeHook();
    unsubscribeSettings();
    broker.dispose();
  };
}
