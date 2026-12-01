import { type NodeKind, SECTION_IDS, type SectionId, sectionNumber } from './kinds';
import type { Graph } from './schema';
import { sectionGroups } from './sections';

// Positions, sizes and camera placement (D5 "Camera", CP-7, TR-9, plan D8). Pure: no three import.

/** One decimal, with -0 folded to 0: the layout's and the ring's shared rounding. */
export const round1 = (v: number) => Math.round(v * 10) / 10 + 0;

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Bounds {
  x: readonly [number, number];
  y: readonly [number, number];
  z: readonly [number, number];
}

/** Drawn radius per kind. One table, so the layout, the camera and the mesh agree. */
const RADIUS: Record<NodeKind, number> = { root: 12, section: 9, concept: 6 };

export function nodeRadius(node: { kind: NodeKind }): number {
  return RADIUS[node.kind];
}

/**
 * The seven section hubs sit on a ring this far from the root. Clusters are about 60 across,
 * so neighbouring hubs (2 x 300 x sin(pi/7), about 260 apart) keep four cluster radii between them.
 */
export const HUB_RING_RADIUS = 300;
/** Alternate hubs step forward and back by this much, so the ring reads as 3D while orbiting. */
const HUB_DEPTH = 50;

/**
 * A section hub's pinned position: evenly spaced on a ring in the x/y plane (facing the
 * default camera), section 01 at the top, going clockwise.
 */
export function hubAnchor(section: SectionId): Vec3 {
  const i = sectionNumber(section) - 1;
  const angle = Math.PI / 2 - (2 * Math.PI * i) / SECTION_IDS.length;
  return {
    x: round1(HUB_RING_RADIUS * Math.cos(angle)),
    y: round1(HUB_RING_RADIUS * Math.sin(angle)),
    z: i % 2 === 0 ? HUB_DEPTH : -HUB_DEPTH,
  };
}

export interface ClusterStats {
  /** Per section: the hub and the radius of the sphere around it that holds every member mesh. */
  clusters: { section: SectionId; hub: Vec3; radius: number }[];
  /** The smallest hub-to-hub distance. */
  minHubDistance: number;
  maxClusterRadius: number;
  /** True when no two clusters' bounding spheres touch. */
  separated: boolean;
}

const dist = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** How far apart the laid-out sections are: the layout test and the smoke assert `separated`. */
export function clusterStats(graph: Pick<Graph, 'nodes'>): ClusterStats {
  const clusters: ClusterStats['clusters'] = sectionGroups(graph).map(
    ({ section, hub, members }) => ({
      section,
      hub: { x: hub.x, y: hub.y, z: hub.z },
      radius: members.reduce((r, n) => Math.max(r, dist(n, hub) + nodeRadius(n)), nodeRadius(hub)),
    }),
  );
  let minHubDistance = Number.POSITIVE_INFINITY;
  let separated = true;
  for (const [i, a] of clusters.entries()) {
    for (const b of clusters.slice(i + 1)) {
      const d = dist(a.hub, b.hub);
      minHubDistance = Math.min(minHubDistance, d);
      if (d <= a.radius + b.radius) separated = false;
    }
  }
  return {
    clusters,
    minHubDistance,
    maxClusterRadius: Math.max(0, ...clusters.map((c) => c.radius)),
    separated,
  };
}

export const FLY_MS = 240;

/** 240ms (DESIGN.md --motion-slow), or an instant cut under reduced motion. */
export function flyMs(reducedMotion: boolean): number {
  return reducedMotion ? 0 : FLY_MS;
}

/** Camera distance beyond a node: a hub is framed with its whole cluster in view. */
const FRAME: Record<NodeKind, number> = { root: 0, section: 300, concept: 70 };

/**
 * The camera sits on the ray from the graph centre through the node, looking at it. A node at
 * the centre (the root) gets +z, far enough back to see the whole ring.
 */
export function cameraFor(
  node: Vec3 & { kind: NodeKind },
  bounds: Bounds,
): { position: Vec3; lookAt: Vec3 } {
  const centre = {
    x: (bounds.x[0] + bounds.x[1]) / 2,
    y: (bounds.y[0] + bounds.y[1]) / 2,
    z: (bounds.z[0] + bounds.z[1]) / 2,
  };
  const dx = node.x - centre.x;
  const dy = node.y - centre.y;
  const dz = node.z - centre.z;
  const len = Math.hypot(dx, dy, dz);
  const atCentre = len < 1e-9;
  const dir = atCentre ? { x: 0, y: 0, z: 1 } : { x: dx / len, y: dy / len, z: dz / len };
  const span = Math.max(bounds.x[1] - bounds.x[0], bounds.y[1] - bounds.y[0]);
  const distance = atCentre ? Math.max(span * 1.1, 200) : 4 * nodeRadius(node) + FRAME[node.kind];
  // From off the ring, a hub is seen from the front (+z) and a little outside, not edge-on.
  const view = atCentre ? dir : normalise({ x: dir.x * 0.5, y: dir.y * 0.5, z: 1 });
  return {
    position: {
      x: node.x + view.x * distance,
      y: node.y + view.y * distance,
      z: node.z + view.z * distance,
    },
    lookAt: { x: node.x, y: node.y, z: node.z },
  };
}

function normalise(v: Vec3): Vec3 {
  const l = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / l, y: v.y / l, z: v.z / l };
}
