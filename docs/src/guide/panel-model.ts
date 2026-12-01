import { EDGE_LABELS, KIND_STYLE, type KindShape, type NodeKind } from './kinds';
import { groupNeighbours, type NeighbourGraph, type NeighbourGroup } from './neighbours';
import type { Graph, GraphNode, Link, Term, Where } from './schema';
import {
  badgeLabel,
  hubOf,
  membersOf,
  type NodeIndex,
  nodeIndex,
  nodeToken,
  sectionLinks,
} from './sections';
import type { GuideState } from './state';
import { chapterOf, tourStopsFor } from './tour';

// The click-panel contract (plan "Click panel spec", F1-F15, plan D8). Pure: DetailPanel.tsx
// renders this model and GuideIndex renders the same fields with JS off.

export type PanelGraph = Pick<Graph, 'nodes' | 'edges' | 'tour'>;

/** What the panel reads from the state: a hover or a search edit never rebuilds it. */
export type PanelState = Pick<GuideState, 'selected' | 'selectedEdge' | 'trail' | 'tour'>;

export const BODY_COLLAPSE_CHARS = 600;

/** A node row with its colour: members of a hub, the section a concept is in. */
export interface NodeRef {
  id: string;
  title: string;
  lead: string;
  token: string;
}

/** One linked section and the concept links that make the link (a hub's "Connected sections"). */
export interface Connection {
  section: NodeRef;
  links: { from: { id: string; title: string }; to: { id: string; title: string }; why: string }[];
}

export interface NodePanel {
  mode: 'node';
  id: string;
  /** F3: badge. `token` is the node's section colour. */
  kind: { kind: NodeKind; label: string; shape: KindShape; token: string };
  /** The section hub a concept belongs to: the badge opens it. Null on a hub and the root. */
  section: NodeRef | null;
  title: string;
  /** F2: empty (hidden) until there is a previous node. */
  breadcrumbs: { id: string; title: string; current: boolean }[];
  canGoBack: boolean;
  /** F6: the first tour stop of this node. */
  tourStop: { step: number; label: string; startHere: boolean } | null;
  /** F7: the running tour's text, only while the selected node is the current stop. */
  tourText: { title: string; text: string } | null;
  /** Plain language first: what this is. */
  lead: string;
  summary: string | null;
  /** F9: `collapsible` means show `preview` behind "Show more". */
  body: { full: string; preview: string; collapsible: boolean } | null;
  /** A hub's members, in reading order. */
  members: NodeRef[];
  /** A section hub's links to other sections. */
  connections: Connection[];
  terms: (Omit<Term, 'see'> & { see: { id: string; title: string } | null })[];
  snippet: NonNullable<GraphNode['snippet']> | null;
  /** Concept-to-concept links; membership and section links have their own blocks. */
  neighbours: NeighbourGroup[];
  where: Where[];
  /** "Read more": the docs page first, then the extra links. */
  readMore: Link[];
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

/**
 * The neighbour groups the panel and the index list: the `relates` links only. `part-of` is the
 * badge and the members list; `connects` is the "Connected sections" block.
 */
export function panelNeighbours(
  graph: NeighbourGraph,
  id: string,
  expanded?: ReadonlySet<string>,
  cap?: number,
): NeighbourGroup[] {
  return groupNeighbours(graph, id, expanded, cap).filter((g) => g.kind === 'relates');
}

function refOf(n: GraphNode): NodeRef {
  return { id: n.id, title: n.title, lead: n.lead, token: nodeToken(n) };
}

/**
 * For a section hub: every other section linked to it, with the concept links behind each. Reads
 * the one section-link rule (`sectionLinks`), the same groups build.ts turns into `connects` edges.
 */
export function connections(
  graph: Pick<Graph, 'nodes' | 'edges'>,
  hubId: string,
  byId: NodeIndex = nodeIndex(graph),
): Connection[] {
  const hub = byId.get(hubId);
  if (hub?.kind !== 'section') return [];
  const out: Connection[] = [];
  for (const link of sectionLinks(byId, graph.edges)) {
    const otherId =
      link.hubs[0] === hubId ? link.hubs[1] : link.hubs[1] === hubId ? link.hubs[0] : null;
    const other = otherId === null ? undefined : byId.get(otherId);
    if (!other) continue;
    out.push({
      section: refOf(other),
      links: link.edges.flatMap((e) => {
        const a = byId.get(e.source);
        const b = byId.get(e.target);
        if (!a || !b) return [];
        const [mine, theirs] = a.section === hub.section ? [a, b] : [b, a];
        return [
          {
            from: { id: mine.id, title: mine.title },
            to: { id: theirs.id, title: theirs.title },
            why: e.why,
          },
        ];
      }),
    });
  }
  return out.sort(
    (x, y) => (byId.get(x.section.id)?.number ?? 0) - (byId.get(y.section.id)?.number ?? 0),
  );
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

function nodePanel(graph: PanelGraph, state: PanelState, node: GraphNode): NodePanel {
  const byId = nodeIndex(graph);
  const titleOf = (id: string) => byId.get(id)?.title ?? id;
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

  const trail = state.trail.filter((id) => byId.has(id));
  const breadcrumbs =
    trail.length > 1
      ? trail.map((id) => ({ id, title: titleOf(id), current: id === node.id }))
      : [];
  const hub =
    node.kind === 'concept' && node.section !== undefined ? hubOf(byId, node.section) : undefined;

  return {
    mode: 'node',
    id: node.id,
    kind: {
      kind: node.kind,
      label: badgeLabel(node, graph),
      shape: style.shape,
      token: nodeToken(node),
    },
    section: hub ? refOf(hub) : null,
    title: node.title,
    breadcrumbs,
    canGoBack: breadcrumbs.length > 0,
    tourStop,
    tourText,
    lead: node.lead,
    summary: node.summary ?? null,
    body: bodyBlock(node.body),
    members: membersOf(byId, node).map(refOf),
    connections: connections(graph, node.id, byId),
    terms: (node.terms ?? []).map((t) => ({
      term: t.term,
      text: t.text,
      see: t.see !== undefined && byId.has(t.see) ? { id: t.see, title: titleOf(t.see) } : null,
    })),
    snippet: node.snippet ?? null,
    neighbours: panelNeighbours(graph, node.id),
    where: node.where,
    readMore: [...(node.docs ? [node.docs] : []), ...node.links],
    // build.ts owns the label ("Edit on GitHub").
    source: node.source ? { label: node.source.label, href: node.source.href } : null,
    shareId: node.id,
  };
}

/** The panel for the current selection, or null when nothing is open. */
export function panelModel(graph: PanelGraph, state: PanelState): PanelModel | null {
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

/** CP-22 hover text: a strict subset of the panel (title, badge, lead). Never click-only content. */
export function tooltipText(
  node: Pick<GraphNode, 'title' | 'kind' | 'lead' | 'section' | 'number'>,
  graph: Pick<Graph, 'nodes'>,
): { title: string; kind: string; summary: string } {
  return { title: node.title, kind: badgeLabel(node, graph), summary: node.lead };
}
