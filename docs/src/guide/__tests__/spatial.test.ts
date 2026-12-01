import { describe, expect, it } from 'vitest';
import { SECTION_IDS } from '../kinds';
import { cameraFor, clusterStats, flyMs, HUB_RING_RADIUS, hubAnchor, nodeRadius } from '../spatial';
import { GRAPH } from './graph-fixture';

const bounds = { x: [-20, 20], y: [-20, 20], z: [-10, 10] } as const;

function sub(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}
const len = (v: { x: number; y: number; z: number }) => Math.hypot(v.x, v.y, v.z);
const find = (id: string) => {
  const n = GRAPH.nodes.find((x) => x.id === id);
  if (!n) throw new Error(`fixture has no ${id}`);
  return n;
};

describe('cameraFor (CP-7)', () => {
  const node = find('tools');

  it('looks at the node from in front (+z) and a little outside the ring', () => {
    const cam = cameraFor(node, bounds);
    expect(cam.lookAt).toEqual({ x: node.x, y: node.y, z: node.z });
    const toCam = sub(cam.position, node);
    expect(len(toCam)).toBeCloseTo(4 * nodeRadius(node) + 70, 6);
    expect(toCam.z).toBeGreaterThan(0);
    expect(toCam.x).toBeGreaterThan(0); // tools sits right of the centre
  });

  it('frames a section hub from further back than a concept', () => {
    const hub = find('section-models');
    expect(len(sub(cameraFor(hub, bounds).position, hub))).toBeGreaterThan(
      len(sub(cameraFor(node, bounds).position, node)),
    );
  });

  it('measures the centre from the bounds midpoint, not the origin', () => {
    const shifted = { x: [180, 220], y: [-20, 20], z: [-10, 10] } as const;
    expect(cameraFor(node, shifted).position.x).toBeLessThan(node.x);
  });

  it('pulls back far enough to see the whole ring for the node at the centre', () => {
    const wide = { x: [-300, 300], y: [-300, 300], z: [-50, 50] } as const;
    const cam = cameraFor({ ...find('overview'), x: 0, y: 0, z: 0 }, wide);
    expect(cam.position.x).toBe(0);
    expect(cam.position.y).toBe(0);
    expect(cam.position.z).toBeGreaterThanOrEqual(600);
  });
});

describe('nodeRadius', () => {
  it('draws the root largest, then a hub, then a concept', () => {
    expect(nodeRadius({ kind: 'root' })).toBeGreaterThan(nodeRadius({ kind: 'section' }));
    expect(nodeRadius({ kind: 'section' })).toBeGreaterThan(nodeRadius({ kind: 'concept' }));
  });
});

describe('hubAnchor and clusterStats (plan D8)', () => {
  it('puts the seven hubs on the ring, each at HUB_RING_RADIUS in x/y', () => {
    for (const s of SECTION_IDS) {
      const p = hubAnchor(s);
      expect(Math.hypot(p.x, p.y)).toBeCloseTo(HUB_RING_RADIUS, 0);
    }
  });

  it('reports hub spacing and cluster radius, and flags touching clusters', () => {
    const stats = clusterStats(GRAPH);
    expect(stats.clusters.map((c) => c.section)).toEqual(['loop', 'models']);
    expect(stats.minHubDistance).toBeCloseTo(Math.hypot(100, 100, 100), 6);
    expect(stats.separated).toBe(true);
    const near = {
      nodes: GRAPH.nodes.map((n) =>
        n.id === 'section-models' ? { ...n, x: 5, y: 100, z: 50 } : n,
      ),
    };
    expect(clusterStats(near).separated).toBe(false);
  });
});

describe('flyMs (TR-9)', () => {
  it('is 240 normally and 0 under reduced motion', () => {
    expect(flyMs(false)).toBe(240);
    expect(flyMs(true)).toBe(0);
  });
});
