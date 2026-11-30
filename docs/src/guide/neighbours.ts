import type { EdgeKind, NodeKind } from './kinds';
import { EDGE_LABELS } from './kinds';
import type { Graph, GraphEdge, GraphNode } from './schema';

// Neighbour groups for the panel (F12) and the focus/dim sets for the scene (CP-7).

export type NeighbourGraph = Pick<Graph, 'nodes' | 'edges'>;

export const GROUP_CAP = 12;

export interface NeighbourRow {
  node: GraphNode;
  edge: GraphEdge;
}

export interface NeighbourGroup {
  label: string;
  kind: EdgeKind;
  /** `both` for the undirected `relates` kind. */
  direction: 'outgoing' | 'incoming' | 'both';
  count: number;
  rows: NeighbourRow[];
  hasMore: boolean;
}

// F12 order: for each kind, the outgoing label then the incoming one.
const ORDER: { kind: EdgeKind; direction: NeighbourGroup['direction'] }[] = [
  { kind: 'implements', direction: 'outgoing' },
  { kind: 'implements', direction: 'incoming' },
  { kind: 'depends-on', direction: 'outgoing' },
  { kind: 'depends-on', direction: 'incoming' },
  { kind: 'in-layer', direction: 'outgoing' },
  { kind: 'in-layer', direction: 'incoming' },
  { kind: 'member-of', direction: 'outgoing' },
  { kind: 'member-of', direction: 'incoming' },
  { kind: 'uses-tool', direction: 'outgoing' },
  { kind: 'uses-tool', direction: 'incoming' },
  { kind: 'explains', direction: 'outgoing' },
  { kind: 'explains', direction: 'incoming' },
  { kind: 'relates', direction: 'both' },
];

function labelFor(kind: EdgeKind, direction: NeighbourGroup['direction']): string {
  return direction === 'incoming' ? EDGE_LABELS[kind].incoming : EDGE_LABELS[kind].outgoing;
}

/**
 * Neighbours of `id` grouped by direction-aware label, in the fixed F12 order.
 * A group is capped at `cap` rows (default 12) unless its label is in `expanded`;
 * the static index and guide.md pass `Infinity` to list every row.
 */
export function groupNeighbours(
  graph: NeighbourGraph,
  id: string,
  expanded: ReadonlySet<string> = new Set(),
  cap: number = GROUP_CAP,
): NeighbourGroup[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const buckets = new Map<string, NeighbourRow[]>();
  for (const edge of graph.edges) {
    if (edge.source === edge.target || (edge.source !== id && edge.target !== id)) continue;
    const other = byId.get(edge.source === id ? edge.target : edge.source);
    if (!other) continue;
    const direction =
      edge.kind === 'relates' ? 'both' : edge.source === id ? 'outgoing' : 'incoming';
    const key = `${edge.kind}:${direction}`;
    const rows = buckets.get(key) ?? [];
    rows.push({ node: other, edge });
    buckets.set(key, rows);
  }
  const groups: NeighbourGroup[] = [];
  for (const { kind, direction } of ORDER) {
    const rows = buckets.get(`${kind}:${direction}`);
    if (!rows) continue;
    rows.sort((a, b) =>
      a.node.title < b.node.title
        ? -1
        : a.node.title > b.node.title
          ? 1
          : a.node.id < b.node.id
            ? -1
            : 1,
    );
    const label = labelFor(kind, direction);
    const open = expanded.has(label);
    groups.push({
      label,
      kind,
      direction,
      count: rows.length,
      rows: open ? rows : rows.slice(0, cap),
      hasMore: !open && rows.length > cap,
    });
  }
  return groups;
}

function adjacency(graph: NeighbourGraph): Map<string, Set<string>> {
  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    const set = adj.get(a) ?? new Set<string>();
    set.add(b);
    adj.set(a, set);
  };
  for (const e of graph.edges) {
    if (e.source === e.target) continue;
    link(e.source, e.target);
    link(e.target, e.source);
  }
  return adj;
}

/** Direct neighbours, each counted once whatever the direction. */
export function neighbourIds(graph: NeighbourGraph, id: string): Set<string> {
  return new Set(adjacency(graph).get(id) ?? []);
}

export interface FocusSet {
  focus: ReadonlySet<string>;
  neighbour: ReadonlySet<string>;
  dim: ReadonlySet<string>;
}

/**
 * Which nodes the scene draws as focus, neighbour and dim (CP-7, NV-5, NV-6).
 * With a selection, everything outside the `depth`-hop neighbourhood is dim.
 * With none, only faded kinds are dim. A faded kind moves a node to `dim`; it is
 * never removed. The focused node and tour `highlight` nodes are never dimmed.
 * `matches` is the search result set (NV-3): while it is given, every node outside it
 * (and outside the focus) is dim, a non-matching neighbour included. An empty set dims all.
 */
export function focusSet(
  graph: NeighbourGraph,
  id: string | null,
  depth: 1 | 2,
  fadedKinds: readonly NodeKind[],
  highlight: readonly string[] = [],
  matches?: ReadonlySet<string>,
): FocusSet {
  const kindOf = new Map(graph.nodes.map((n) => [n.id, n.kind]));
  const faded = new Set(fadedKinds);
  const focus = new Set<string>();
  const neighbour = new Set<string>();

  if (id !== null && kindOf.has(id)) {
    const adj = adjacency(graph);
    focus.add(id);
    let frontier = [id];
    for (let hop = 0; hop < depth; hop++) {
      const next: string[] = [];
      for (const from of frontier) {
        for (const to of adj.get(from) ?? []) {
          if (focus.has(to) || neighbour.has(to)) continue;
          neighbour.add(to);
          next.push(to);
        }
      }
      frontier = next;
    }
  }
  for (const h of highlight) {
    if (!kindOf.has(h)) continue;
    focus.add(h);
    neighbour.delete(h);
  }
  const selecting = focus.size > 0;
  for (const n of [...neighbour]) {
    const kind = kindOf.get(n);
    if (kind !== undefined && faded.has(kind)) neighbour.delete(n);
  }
  if (matches) {
    for (const n of [...neighbour]) if (!matches.has(n)) neighbour.delete(n);
  }
  const dim = new Set<string>();
  for (const [nodeId, kind] of kindOf) {
    if (focus.has(nodeId) || neighbour.has(nodeId)) continue;
    if (matches) {
      if (!matches.has(nodeId) || faded.has(kind)) dim.add(nodeId);
    } else if (selecting || faded.has(kind)) dim.add(nodeId);
  }
  return { focus, neighbour, dim };
}
