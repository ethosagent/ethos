import type { Graph, GraphNode } from './schema';

// Title-first substring search over title + subtitle + summary + id (NV-3).

export const MAX_RESULTS = 8;

type Searchable = Pick<Graph, 'nodes'>;

function score(node: GraphNode, q: string): number | null {
  const title = node.title.toLowerCase();
  if (title.startsWith(q)) return 0;
  if (title.includes(q)) return 1;
  if (node.id.includes(q) || node.subtitle?.toLowerCase().includes(q)) return 2;
  if (node.summary.toLowerCase().includes(q)) return 3;
  return null;
}

function ranked(graph: Searchable, query: string): GraphNode[] {
  const q = query.trim().toLowerCase();
  if (q === '') return [];
  const hits: { node: GraphNode; score: number }[] = [];
  for (const node of graph.nodes) {
    const s = score(node, q);
    if (s !== null) hits.push({ node, score: s });
  }
  hits.sort(
    (a, b) =>
      a.score - b.score ||
      b.node.weight - a.node.weight ||
      (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0),
  );
  return hits.map((h) => h.node);
}

export function searchNodes(graph: Searchable, query: string): GraphNode[] {
  return ranked(graph, query).slice(0, MAX_RESULTS);
}

/** Every match, uncapped: the map dims all nodes outside it while a query has text. */
export function matchSet(graph: Searchable, query: string): Set<string> {
  return new Set(ranked(graph, query).map((n) => n.id));
}
