import { describe, expect, it } from 'vitest';
import { cameraFor, flyMs, nodeRadius } from '../spatial';
import { GRAPH } from './graph-fixture';

const bounds = { x: [-20, 20], y: [-20, 20], z: [-10, 10] } as const;

function sub(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}
const len = (v: { x: number; y: number; z: number }) => Math.hypot(v.x, v.y, v.z);

describe('cameraFor (CP-7)', () => {
  const node = GRAPH.nodes.find((n) => n.id === 'ext-anthropic');
  if (!node) throw new Error('fixture');

  it('lies on the centre to node ray, 4 x radius + 60 beyond the node', () => {
    const cam = cameraFor(node, bounds);
    const centre = { x: 0, y: 0, z: 0 };
    const toNode = sub(node, centre);
    const toCam = sub(cam.position, node);
    expect(cam.lookAt).toEqual({ x: node.x, y: node.y, z: node.z });
    expect(len(toCam)).toBeCloseTo(4 * nodeRadius(node) + 60, 6);
    // same direction as centre -> node
    const dot = toNode.x * toCam.x + toNode.y * toCam.y + toNode.z * toCam.z;
    expect(dot / (len(toNode) * len(toCam))).toBeCloseTo(1, 9);
  });

  it('measures the centre from the bounds midpoint, not the origin', () => {
    const shifted = { x: [80, 120], y: [-20, 20], z: [-10, 10] } as const;
    const cam = cameraFor(node, shifted);
    // node.x = 20 is left of the centre x = 100, so the camera sits further left
    expect(cam.position.x).toBeLessThan(node.x);
  });

  it('falls back to +z for a node at the centre', () => {
    const atCentre = { ...node, x: 0, y: 0, z: 0 };
    const cam = cameraFor(atCentre, bounds);
    expect(cam.position.x).toBe(0);
    expect(cam.position.y).toBe(0);
    expect(cam.position.z).toBeCloseTo(4 * nodeRadius(atCentre) + 60, 6);
  });
});

describe('nodeRadius', () => {
  it('grows with sqrt(weight) and never collapses to 0', () => {
    const base = { kind: 'package' as const, weight: 1 };
    expect(nodeRadius({ ...base, weight: 4 })).toBeCloseTo(2 * nodeRadius(base), 9);
    expect(nodeRadius({ ...base, weight: 0 })).toBeGreaterThan(0);
  });
});

describe('flyMs (TR-9)', () => {
  it('is 240 normally and 0 under reduced motion', () => {
    expect(flyMs(false)).toBe(240);
    expect(flyMs(true)).toBe(0);
  });
});
