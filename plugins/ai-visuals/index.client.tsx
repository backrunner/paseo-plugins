import type { PluginClientContext } from '@getpaseo/plugin/client';
import { TIMELINE_KIND, visualTimelineDataSchema } from './shared/contracts';
import { VisualTimelineCard } from './client/timeline-card';
import { renderVisualToolTransformer } from './client/transformer';

export default function contribute(client: PluginClientContext) {
  const stopRenderer = client.addTimelineRenderer({
    kind: TIMELINE_KIND,
    version: 1,
    schema: visualTimelineDataSchema,
    Component: VisualTimelineCard,
  });
  const stopTransformer = client.addTimelineTransformer(renderVisualToolTransformer);

  return () => {
    stopTransformer();
    stopRenderer();
  };
}
