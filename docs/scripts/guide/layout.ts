// Pure: Graph -> Graph with x, y, z and bounds. d3-force-3d, seeded, fixed tick count.
import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  forceZ,
  type SimNode,
} from 'd3-force-3d';
import type { EdgeKind, Graph, NodeKind } from '../../src/guide/schema';
import { nodeRadius } from '../../src/guide/spatial';

const SEED = 0x5eed;
const TICKS = 400;

/** Numerical Recipes LCG: the same seed gives the same layout on every machine. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Link length by edge kind: structural edges are loose, membership edges are tight. */
const LINK_DISTANCE: Record<EdgeKind, number> = {
  'depends-on': 60,
  'in-layer': 90,
  'member-of': 35,
  'uses-tool': 50,
  explains: 80,
  implements: 60,
  relates: 70,
};

/** Y bands per kind, so layers, packages and extensions form readable strata. */
const BAND_Y: Record<NodeKind, number> = {
  layer: 180,
  app: 140,
  package: 100,
  extension: 40,
  'extension-family': 40,
  concept: 0,
  personality: -30,
  tool: -80,
  doc: -140,
};

/** Gap kept between two meshes, on top of their drawn radii. */
const PAD = 4;
const round1 = (v: number) => Math.round(v * 10) / 10 + 0;

interface SimEntry extends SimNode {
  id: string;
  kind: NodeKind;
  weight: number;
}

export function layout(graph: Graph): Graph {
  const sim: SimEntry[] = graph.nodes.map((n) => ({ id: n.id, kind: n.kind, weight: n.weight }));
  const links = graph.edges.map((e) => ({ source: e.source, target: e.target, kind: e.kind }));
  const simulation = forceSimulation(sim, 3)
    .randomSource(lcg(SEED))
    .force(
      'link',
      forceLink<SimEntry, (typeof links)[number]>(links)
        .id((n) => n.id)
        .distance((l) => LINK_DISTANCE[l.kind]),
    )
    .force('charge', forceManyBody().strength(-120))
    .force(
      'collide',
      forceCollide<SimEntry>((n) => nodeRadius(n) + PAD),
    )
    .force('x', forceX(0).strength(0.03))
    .force('y', forceY((n: SimEntry) => BAND_Y[n.kind]).strength(0.08))
    .force('z', forceZ(0).strength(0.02))
    .stop();
  for (let i = 0; i < TICKS; i++) simulation.tick();

  const at = new Map(sim.map((n) => [n.id, n]));
  const nodes = graph.nodes.map((n) => {
    const p = at.get(n.id);
    return { ...n, x: round1(p?.x ?? 0), y: round1(p?.y ?? 0), z: round1(p?.z ?? 0) };
  });
  const range = (pick: (n: (typeof nodes)[number]) => number): [number, number] =>
    nodes.length === 0 ? [0, 0] : [Math.min(...nodes.map(pick)), Math.max(...nodes.map(pick))];
  return {
    ...graph,
    nodes,
    bounds: { x: range((n) => n.x), y: range((n) => n.y), z: range((n) => n.z) },
  };
}
