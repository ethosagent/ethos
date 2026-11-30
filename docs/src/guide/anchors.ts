import { KIND_ORDER } from './kinds';
import type { Graph } from './schema';

/**
 * Every element id GuideIndex renders: the page anchors, one `tour-<n>` per step, one
 * `kind-<kind>` per kind that has nodes, and one id per node. Docusaurus only counts anchors it
 * is told about (`useBrokenLinks().collectAnchor`), so `/guide` reports these to
 * `onBrokenAnchors`. anchors.test.ts renders GuideIndex and fails if the two lists drift.
 */
export function pageAnchors(graph: Graph): string[] {
  const kinds = KIND_ORDER.filter((kind) => graph.nodes.some((n) => n.kind === kind));
  return [
    'tour',
    'tour-heading',
    'index',
    'index-heading',
    ...graph.tour.steps.map((_, i) => `tour-${i + 1}`),
    ...kinds.map((kind) => `kind-${kind}`),
    ...graph.nodes.map((n) => n.id),
  ];
}
