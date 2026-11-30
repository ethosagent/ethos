import { EDGE_LABELS, KIND_STYLE, type KindShape, type NodeKind } from './kinds';
import { groupNeighbours, type NeighbourGroup } from './neighbours';
import type { Graph, GraphNode, Link } from './schema';
import type { GuideState } from './state';
import { nodeToken } from './theme';
import { chapterOf, tourStopsFor } from './tour';

// The click-panel contract (plan "Click panel spec", F1-F15). Pure: DetailPanel.tsx
// renders this model and GuideIndex renders the same fields with JS off.

export type PanelGraph = Pick<Graph, 'nodes' | 'edges' | 'tour'>;

export const BODY_COLLAPSE_CHARS = 600;
export const DOCS_EMPTY_TEXT = 'No docs page for this yet. The source is the reference.';

export interface NodePanel {
  mode: 'node';
  id: string;
  /** F3: badge. `token` is the node's own token (the accent for a personality). */
  kind: { kind: NodeKind; label: string; shape: KindShape; token: string };
  title: string;
  subtitle: string | undefined;
  /** F2: empty (hidden) until there is a previous node. */
  breadcrumbs: { id: string; title: string; current: boolean }[];
  canGoBack: boolean;
  /** F6: the first tour stop of this node. */
  tourStop: { step: number; label: string; startHere: boolean } | null;
  /** F7: the running tour's text, only while the selected node is the current stop. */
  tourText: { title: string; text: string } | null;
  summary: string;
  /** F9: `collapsible` means show `preview` behind "Show more". */
  body: { full: string; preview: string; collapsible: boolean } | null;
  meta: { label: string; value: string }[];
  snippet: NonNullable<GraphNode['snippet']> | null;
  neighbours: NeighbourGroup[];
  docs: Link | null;
  docsEmpty: string | null;
  links: Link[];
  source: { label: string; href: string } | null;
  /** F15: the app builds the URL with `shareUrl(siteUrl, shareId)`. */
  shareId: string;
}

export interface EdgePanel {
  mode: 'edge';
  heading: string;
  source: { id: string; title: string };
  target: { id: string; title: string };
  label: string;
  why: string;
  /** The deep link is the source node's hash (CP-20). */
  shareId: string;
}

export type PanelModel = NodePanel | EdgePanel;

export function edgePanelHeading(sourceTitle: string, targetTitle: string): string {
  return `${sourceTitle} → ${targetTitle}`;
}

function firstParagraph(text: string): string {
  return (text.split(/\n\s*\n/)[0] ?? '').trim();
}

function bodyBlock(body: string): NodePanel['body'] {
  if (body.trim() === '') return null;
  const preview = firstParagraph(body);
  return {
    full: body,
    preview,
    collapsible: body.length > BODY_COLLAPSE_CHARS && preview.length < body.length,
  };
}

function nodePanel(graph: PanelGraph, state: GuideState, node: GraphNode): NodePanel {
  const titleOf = (id: string) => graph.nodes.find((n) => n.id === id)?.title ?? id;
  const style = KIND_STYLE[node.kind];
  const running = state.tour !== null;

  const stops = tourStopsFor(graph, node.id);
  const first = stops[0];
  const chapter = first === undefined ? null : chapterOf(graph.tour, first);
  const tourStop =
    first !== undefined && chapter
      ? {
          step: first,
          label: `Tour stop ${first + 1} of ${graph.tour.steps.length} · Chapter ${chapter.number}`,
          startHere: !running,
        }
      : null;

  const current = state.tour ? graph.tour.steps[state.tour.step] : undefined;
  const tourText =
    current && current.node === node.id ? { title: current.title, text: current.text } : null;

  const trail = state.trail.filter((id) => graph.nodes.some((n) => n.id === id));
  const breadcrumbs =
    trail.length > 1
      ? trail.map((id) => ({ id, title: titleOf(id), current: id === node.id }))
      : [];

  return {
    mode: 'node',
    id: node.id,
    kind: { kind: node.kind, label: style.label, shape: style.shape, token: nodeToken(node) },
    title: node.title,
    subtitle: node.subtitle,
    breadcrumbs,
    canGoBack: breadcrumbs.length > 0,
    tourStop,
    tourText,
    summary: node.summary,
    body: bodyBlock(node.body),
    meta: node.meta,
    snippet: node.snippet ?? null,
    neighbours: groupNeighbours(graph, node.id),
    docs: node.docs,
    docsEmpty: node.docs === null ? DOCS_EMPTY_TEXT : null,
    links: node.links,
    // build.ts owns the label ("Edit on GitHub" or "View source on GitHub").
    source: node.source ? { label: node.source.label, href: node.source.href } : null,
    shareId: node.id,
  };
}

/** The panel for the current selection, or null when nothing is open. */
export function panelModel(graph: PanelGraph, state: GuideState): PanelModel | null {
  const ref = state.selectedEdge;
  if (ref) {
    const edge = graph.edges.find(
      (e) => e.source === ref.source && e.target === ref.target && e.kind === ref.kind,
    );
    const source = graph.nodes.find((n) => n.id === ref.source);
    const target = graph.nodes.find((n) => n.id === ref.target);
    if (edge && source && target) {
      return {
        mode: 'edge',
        heading: edgePanelHeading(source.title, target.title),
        source: { id: source.id, title: source.title },
        target: { id: target.id, title: target.title },
        label: EDGE_LABELS[edge.kind].outgoing,
        why: edge.why,
        shareId: source.id,
      };
    }
  }
  const node = state.selected ? graph.nodes.find((n) => n.id === state.selected) : undefined;
  return node ? nodePanel(graph, state, node) : null;
}

/** CP-22 hover text: a strict subset of the panel (title, kind, summary). Never click-only content. */
export function tooltipText(node: Pick<GraphNode, 'title' | 'kind' | 'summary'>): {
  title: string;
  kind: string;
  summary: string;
} {
  return { title: node.title, kind: KIND_STYLE[node.kind].label, summary: node.summary };
}
