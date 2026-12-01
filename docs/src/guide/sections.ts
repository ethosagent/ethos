import {
  KIND_STYLE,
  type NodeKind,
  padNumber,
  ROOT_ID,
  ROOT_TOKEN,
  SECTION_IDS,
  SECTION_TOKEN,
  type SectionId,
  sectionNodeId,
  sectionNumber,
} from './kinds';
import type { GraphEdge, GraphNode } from './schema';

// Section order and section colour (plan D8). Pure. One reading order for NodeNav, the list,
// GuideIndex, guide.md and the page anchors: the root, then each section hub with its members.

type SectionGraph = { readonly nodes: readonly GraphNode[] };
export type NodeIndex = ReadonlyMap<string, GraphNode>;
type Paint = { kind: NodeKind; section?: SectionId | undefined };

export interface SectionGroup {
  section: SectionId;
  hub: GraphNode;
  /** Concepts in the hub's `members` order. */
  members: GraphNode[];
}

const indexes = new WeakMap<readonly GraphNode[], NodeIndex>();

/** id -> node. Built once per `nodes` array, so every caller shares one map. */
export function nodeIndex(graph: SectionGraph): NodeIndex {
  let index = indexes.get(graph.nodes);
  if (!index) {
    index = new Map(graph.nodes.map((n) => [n.id, n]));
    indexes.set(graph.nodes, index);
  }
  return index;
}

/** The hub node of a section. */
export function hubOf(byId: NodeIndex, section: SectionId): GraphNode | undefined {
  return byId.get(sectionNodeId(section));
}

/** A hub's members, in its `members` order: the root's sections or a section's concepts. */
export function membersOf(source: SectionGraph | NodeIndex, node: Pick<GraphNode, 'members'>) {
  const byId = 'nodes' in source ? nodeIndex(source) : source;
  return (node.members ?? []).flatMap((id) => {
    const m = byId.get(id);
    return m ? [m] : [];
  });
}

/** The heading over a hub's members. */
export function membersLabel(kind: NodeKind): string {
  return kind === 'root' ? 'Sections' : 'In this section';
}

/** The colour group a node is painted in: its section, or `root`. */
export function paintSection(node: Paint): SectionId | 'root' {
  return node.section ?? 'root';
}

/** The CSS token a node is drawn with: its section's colour, or the root's neutral tone. */
export function nodeToken(node: Paint): string {
  const section = paintSection(node);
  return section === 'root' ? ROOT_TOKEN : SECTION_TOKEN[section];
}

export interface SectionLink {
  /** The two section hub ids, smaller id first. */
  hubs: [string, string];
  /** The concept `relates` edges that cross between the two sections. */
  edges: GraphEdge[];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The one section-link rule: every `relates` edge whose two concepts sit in different sections,
 * grouped by the pair of sections. build.ts draws one `connects` edge per group (weight = the
 * group's size) and a hub's panel lists the group as "Connected sections".
 */
export function sectionLinks(
  byId: ReadonlyMap<string, Pick<GraphNode, 'kind' | 'section'>>,
  edges: readonly GraphEdge[],
): SectionLink[] {
  const sectionOf = (id: string) => {
    const n = byId.get(id);
    return n?.kind === 'concept' ? n.section : undefined;
  };
  const groups = new Map<string, SectionLink>();
  for (const e of edges) {
    if (e.kind !== 'relates') continue;
    const a = sectionOf(e.source);
    const b = sectionOf(e.target);
    if (a === undefined || b === undefined || a === b) continue;
    const [x, y] = [sectionNodeId(a), sectionNodeId(b)];
    const hubs: [string, string] = x < y ? [x, y] : [y, x];
    const key = hubs.join('\u0000');
    const group = groups.get(key) ?? { hubs, edges: [] };
    group.edges.push(e);
    groups.set(key, group);
  }
  return [...groups.values()].sort((p, q) => cmp(p.hubs.join(' '), q.hubs.join(' ')));
}

/** `02 Personality` for a hub; the plain title otherwise. The 3D label and NodeNav use it. */
export function displayTitle(node: Pick<GraphNode, 'kind' | 'title' | 'number'>): string {
  return node.kind === 'section' && node.number !== undefined
    ? `${padNumber(node.number)} ${node.title}`
    : node.title;
}

/** The badge text: `02 · Personality` on a concept, `Section 02` on a hub, `The map` on the root. */
export function badgeLabel(node: Paint & { number?: number | undefined }, graph: SectionGraph) {
  if (node.kind === 'section' && node.number !== undefined) {
    return `Section ${padNumber(node.number)}`;
  }
  const section = node.section;
  if (node.kind === 'concept' && section !== undefined) {
    const hub = hubOf(nodeIndex(graph), section);
    return `${padNumber(sectionNumber(section))} · ${hub?.title ?? section}`;
  }
  return KIND_STYLE[node.kind].label;
}

export function rootNode(graph: SectionGraph): GraphNode | undefined {
  return nodeIndex(graph).get(ROOT_ID);
}

/** Every section that has a hub, in SECTION_IDS order, with its members in authored order. */
export function sectionGroups(graph: SectionGraph): SectionGroup[] {
  const byId = nodeIndex(graph);
  const out: SectionGroup[] = [];
  for (const section of SECTION_IDS) {
    const hub = hubOf(byId, section);
    if (hub) out.push({ section, hub, members: membersOf(byId, hub) });
  }
  return out;
}

/** The reading order: root, then each hub followed by its members (V9: every concept has a section). */
export function nodeOrder(graph: SectionGraph): GraphNode[] {
  const root = rootNode(graph);
  return [...(root ? [root] : []), ...sectionGroups(graph).flatMap((g) => [g.hub, ...g.members])];
}
