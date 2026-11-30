import type { NodeKind } from './kinds';

// Camera placement (D5 "Camera", CP-7, TR-9). Pure: no three import.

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

/** Base radius per kind; the scene scales it by sqrt(weight). One table, so the camera and the mesh agree. */
const BASE_RADIUS: Record<NodeKind, number> = {
  concept: 6,
  personality: 8,
  layer: 10,
  package: 5,
  app: 6,
  extension: 4,
  'extension-family': 7,
  tool: 4,
  doc: 3,
};

export function nodeRadius(node: { kind: NodeKind; weight: number }): number {
  return BASE_RADIUS[node.kind] * Math.sqrt(Math.max(node.weight, 1));
}

export const FLY_MS = 240;

/** 240ms (DESIGN.md --motion-slow), or an instant cut under reduced motion. */
export function flyMs(reducedMotion: boolean): number {
  return reducedMotion ? 0 : FLY_MS;
}

/**
 * The camera sits on the ray from the graph centre through the node, `4 x radius + 60`
 * beyond the node, looking at it. A node at the centre gets +z.
 */
export function cameraFor(
  node: Vec3 & { kind: NodeKind; weight: number },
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
  const dir = len < 1e-9 ? { x: 0, y: 0, z: 1 } : { x: dx / len, y: dy / len, z: dz / len };
  const distance = 4 * nodeRadius(node) + 60;
  return {
    position: {
      x: node.x + dir.x * distance,
      y: node.y + dir.y * distance,
      z: node.z + dir.z * distance,
    },
    lookAt: { x: node.x, y: node.y, z: node.z },
  };
}
