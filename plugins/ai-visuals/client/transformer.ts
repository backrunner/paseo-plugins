import type { PluginTimelineTransformerContribution } from '@getpaseo/plugin/client';
import { TOOL_NAME } from '../shared/contracts';

function isRenderVisualToolName(name: string, mcpTool?: string): boolean {
  if (mcpTool === TOOL_NAME) return true;
  if (name === TOOL_NAME) return true;
  if (
    name.endsWith(`__${TOOL_NAME}`) ||
    name.endsWith(`/${TOOL_NAME}`) ||
    name.endsWith(`:${TOOL_NAME}`)
  ) {
    return true;
  }
  return false;
}

function hasRenderedInTimelineFlag(output: unknown): boolean {
  if (!output) return false;
  if (typeof output === 'object') {
    const obj = output as Record<string, unknown>;
    if (obj.renderedInTimeline === true) return true;
    if (
      obj.structuredContent &&
      typeof obj.structuredContent === 'object' &&
      (obj.structuredContent as Record<string, unknown>).renderedInTimeline === true
    ) {
      return true;
    }
    return false;
  }
  if (typeof output === 'string') {
    return (
      output.includes('"renderedInTimeline":true') || output.includes('"renderedInTimeline": true')
    );
  }
  return false;
}

export const renderVisualToolTransformer: PluginTimelineTransformerContribution<'tool_call'> = {
  id: 'ai-visual-hide-rendered-tool-call',
  query: { itemType: 'tool_call' },
  transform({ item }) {
    if (!isRenderVisualToolName(item.name, item.mcp?.tool)) return undefined;
    if (item.status !== 'completed') return undefined;
    if (item.detail.type === 'unknown' && hasRenderedInTimelineFlag(item.detail.output)) {
      return { items: [] };
    }
    return undefined;
  },
};
