import { defineAgentTool, type PluginServerContext } from '@getpaseo/plugin/server';
import {
  TOOL_NAME,
  getRuntimeRpc,
  getVisualRpc,
  renderVisualInputSchema,
} from './shared/contracts';
import { executeRenderVisual } from './server/renderer';
import { getRuntimeBytes } from './server/runtimes';
import { VisualStore } from './server/store';

const MINIMAL_SYSTEM_PROMPT =
  'Use `render_visual` to display Mermaid diagrams, LaTeX/KaTeX formulas, SVG graphics, or AntV Infographics inline.';

export default function contribute(server: PluginServerContext) {
  const store = new VisualStore();

  const renderVisualTool = defineAgentTool({
    name: TOOL_NAME,
    title: 'Render visual',
    description:
      'Render a Mermaid diagram, LaTeX/KaTeX formula, raw SVG graphic, or AntV Infographic inline in chat.',
    input: renderVisualInputSchema,
    async execute(input, { agent, paseo }) {
      const agentRef = paseo.agents.ref(agent.id) as {
        timeline?: {
          append?: (item: {
            type: 'plugin';
            id: string;
            kind: string;
            version: number;
            data: unknown;
          }) => Promise<unknown>;
        };
      };
      return executeRenderVisual(input, {
        agentId: agent.id,
        timeline:
          typeof agentRef.timeline?.append === 'function'
            ? { append: agentRef.timeline.append.bind(agentRef.timeline) }
            : undefined,
        store,
      });
    },
  });

  server.handle(getVisualRpc, async ({ visualId }) => {
    const found = await store.get(visualId);
    if (!found) return { found: false };
    return {
      found: true,
      format: found.format,
      ...(found.title ? { title: found.title } : {}),
      content: found.content,
      ...(found.renderedHtml ? { renderedHtml: found.renderedHtml } : {}),
    };
  });

  server.handle(getRuntimeRpc, ({ engine, encoding }) => getRuntimeBytes(engine, encoding));

  const removeHook = server.addHook('agent.open.before', async ({ request }) => {
    if (request.purpose === 'history') return;
    if (request.background) return;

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
      capabilities?.tools !== false && !capabilities?.disabledTools?.includes(TOOL_NAME);
    if (!canAttachTool) return;

    const tools = request.tools.some((t) => t.name === TOOL_NAME)
      ? request.tools
      : [...request.tools, renderVisualTool];

    const canAppendPrompt = capabilities?.appendSystemPrompt !== false;
    const existingPrompts = request.appendSystemPrompt ?? [];
    const nextPrompts = existingPrompts.includes(MINIMAL_SYSTEM_PROMPT)
      ? existingPrompts
      : [...existingPrompts, MINIMAL_SYSTEM_PROMPT];

    return {
      ...request,
      tools,
      ...(canAppendPrompt ? { appendSystemPrompt: nextPrompts } : {}),
    };
  });

  return () => {
    removeHook();
  };
}
