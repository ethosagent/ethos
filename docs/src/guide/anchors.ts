import type { Graph } from './schema';
import { nodeOrder } from './sections';

/**
 * Every element id GuideIndex renders: the page anchors, one `tour-<n>` per step and one id per
 * node (a section hub's article heads its section). Docusaurus only counts anchors it is told
 * about (`useBrokenLinks().collectAnchor`), so `/guide` reports these to `onBrokenAnchors`.
 * anchors.test.ts renders GuideIndex and fails if the two lists drift.
 */
export function pageAnchors(graph: Graph): string[] {
  return [
    'tour',
    'tour-heading',
    'index',
    'index-heading',
    ...graph.tour.steps.map((_, i) => `tour-${i + 1}`),
    ...nodeOrder(graph).map((n) => n.id),
  ];
}
