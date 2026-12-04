// Pure: Graph -> Graph with x, y, z and bounds. Seeded, fixed tick count (plan D8).
// The root sits at the centre and the seven section hubs are pinned on a wide ring around it,
// so the sections stay clearly apart. Only the concepts move: each is pulled tight around its
// own hub. Concept-to-concept links are left out of the simulation, so a link between two
// sections cannot drag their clusters together; the scene draws them, the layout ignores them.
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
import { isHub } from '../../src/guide/kinds';
import type { Graph, GraphNode } from '../../src/guide/schema';
import { hubAnchor, nodeRadius, round1, type Vec3 } from '../../src/guide/spatial';

const SEED = 0x5eed;
const TICKS = 300;
/** Concept to hub: short, so a section reads as one tight cluster. */
const MEMBER_DISTANCE = 40;
/** Pull of a concept toward its hub. */
const HUB_PULL = 0.3;
/** Gap kept between two meshes, on top of their drawn radii. */
const PAD = 4;

/** Numerical Recipes LCG: the same seed gives the same layout on every machine. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

interface SimEntry extends SimNode {
  id: string;
  kind: GraphNode['kind'];
  home: Vec3;
}

export function layout(graph: Graph): Graph {
  const rand = lcg(SEED);
  const homeOf = (n: GraphNode): Vec3 =>
    n.section === undefined ? { x: 0, y: 0, z: 0 } : hubAnchor(n.section);
  const sim: SimEntry[] = graph.nodes.map((n) => {
    const home = homeOf(n);
    const pinned = isHub(n.kind);
    return {
      id: n.id,
      kind: n.kind,
      home,
      // Concepts start in a small seeded cloud around their hub.
      x: home.x + (pinned ? 0 : (rand() - 0.5) * 20),
      y: home.y + (pinned ? 0 : (rand() - 0.5) * 20),
      z: home.z + (pinned ? 0 : (rand() - 0.5) * 20),
      ...(pinned ? { fx: home.x, fy: home.y, fz: home.z } : {}),
    };
  });
  const hubIds = new Set(graph.nodes.filter((n) => n.kind === 'section').map((n) => n.id));
  // Only concept -> own hub. Hub -> root and every concept <-> concept link stay out.
  const links = graph.edges
    .filter((e) => e.kind === 'part-of' && hubIds.has(e.target))
    .map((e) => ({ source: e.source, target: e.target }));
  const simulation = forceSimulation(sim, 3)
    .randomSource(rand)
    .force(
      'link',
      forceLink<SimEntry, (typeof links)[number]>(links)
        .id((n) => n.id)
        .distance(MEMBER_DISTANCE),
    )
    .force('charge', forceManyBody().strength(-60).distanceMax(90))
    .force(
      'collide',
      forceCollide<SimEntry>((n) => nodeRadius(n) + PAD),
    )
    .force('x', forceX((n: SimEntry) => n.home.x).strength(HUB_PULL))
    .force('y', forceY((n: SimEntry) => n.home.y).strength(HUB_PULL))
    .force('z', forceZ((n: SimEntry) => n.home.z).strength(HUB_PULL))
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
