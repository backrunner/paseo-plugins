import { randomUUID } from 'node:crypto';
import katex from 'katex';
import {
  INLINE_PAYLOAD_MAX_BYTES,
  TIMELINE_KIND,
  type RenderVisualInput,
  type VisualTimelineData,
} from '../shared/contracts';
import { normalizeVisualContent } from '../shared/normalize';
import type { VisualStore } from './store';

export interface TimelineAppender {
  append(item: {
    type: 'plugin';
    id: string;
    kind: string;
    version: number;
    data: VisualTimelineData;
  }): Promise<unknown>;
}

export interface RenderVisualExecutionDeps {
  agentId: string;
  timeline?: TimelineAppender;
  store: VisualStore;
  createId?: () => string;
}

export interface RenderVisualExecutionResult {
  text: string;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export async function executeRenderVisual(
  input: RenderVisualInput,
  deps: RenderVisualExecutionDeps,
): Promise<RenderVisualExecutionResult> {
  const title = input.title?.trim() || undefined;
  let normalized: { content: string; byteLength: number };
  try {
    normalized = normalizeVisualContent(input.format, input.content);
  } catch (error) {
    return {
      isError: true,
      text: error instanceof Error ? error.message : String(error),
    };
  }

  let renderedHtml: string | undefined;
  if (input.format === 'latex') {
    try {
      renderedHtml = katex.renderToString(normalized.content, {
        displayMode: true,
        throwOnError: true,
        output: 'htmlAndMathml',
        strict: 'ignore',
        trust: false,
        maxExpand: 500,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        text: `LaTeX parse error: ${message}`,
      };
    }
  }

  const visualId = (deps.createId ?? randomUUID)();
  const inlineCandidate: VisualTimelineData = {
    visualId,
    format: input.format,
    ...(title ? { title } : {}),
    content: normalized.content,
    ...(renderedHtml ? { renderedHtml } : {}),
    byteLength: normalized.byteLength,
  };

  const inlineBytes = Buffer.byteLength(JSON.stringify(inlineCandidate), 'utf8');
  let timelineData: VisualTimelineData;

  if (inlineBytes <= INLINE_PAYLOAD_MAX_BYTES) {
    timelineData = inlineCandidate;
  } else {
    await deps.store.put({
      visualId,
      format: input.format,
      ...(title ? { title } : {}),
      content: normalized.content,
      ...(renderedHtml ? { renderedHtml } : {}),
      createdAt: Date.now(),
    });
    timelineData = {
      visualId,
      format: input.format,
      ...(title ? { title } : {}),
      external: true,
      byteLength: normalized.byteLength,
    };
  }

  let renderedInTimeline = false;
  if (typeof deps.timeline?.append === 'function') {
    try {
      await deps.timeline.append({
        type: 'plugin',
        id: `${TIMELINE_KIND}:${visualId}`,
        kind: TIMELINE_KIND,
        version: 1,
        data: timelineData,
      });
      renderedInTimeline = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        isError: true,
        text: `Failed to append visual to timeline: ${message}`,
      };
    }
  }

  const label = title ? `${input.format} (${title})` : input.format;
  return {
    text: `Rendered ${label}.`,
    structuredContent: {
      visualId,
      format: input.format,
      ...(title ? { title } : {}),
      renderedInTimeline,
    },
  };
}
