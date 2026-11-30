import { describe, expect, it } from 'vitest';
import type { Graph, GraphNode, NodeKind } from '../../src/guide/schema';
import { nodeRadius } from '../../src/guide/spatial';
import { build } from '../guide/build';
import { layout } from '../guide/layout';
import { sampleSources } from './fixtures';

function overlaps(g: Graph): string[] {
  const out: string[] = [];
  for (const [i, a] of g.nodes.entries()) {
    for (const b of g.nodes.slice(i + 1)) {
      const d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
      // 0.3 absorbs the 1-decimal rounding of x, y and z.
      if (d + 0.3 < nodeRadius(a) + nodeRadius(b)) out.push(`${a.id}/${b.id} ${d.toFixed(1)}`);
    }
  }
  return out;
}

/** A hub with many spokes of mixed kinds: the worst case for the collide force. */
function dense(): Graph {
  const kinds: NodeKind[] = ['package', 'extension', 'tool', 'doc', 'concept', 'layer'];
  const node = (id: string, kind: NodeKind, weight: number): GraphNode => ({
    id,
    kind,
    title: id,
    summary: id,
    body: '',
    docs: null,
    links: [],
    meta: [],
    origin: 'generated',
    x: 0,
    y: 0,
    z: 0,
    weight,
  });
  const nodes = [node('hub', 'package', 30)];
  const edges: Graph['edges'] = [];
  for (let i = 0; i < 30; i++) {
    const id = `spoke-${String(i).padStart(2, '0')}`;
    nodes.push(node(id, kinds[i % kinds.length] ?? 'tool', 1 + (i % 5)));
    edges.push({ source: 'hub', target: id, kind: 'depends-on', why: 'x' });
  }
  return {
    version: 2,
    nodes,
    edges,
    tour: { chapters: [], steps: [] },
    bounds: { x: [0, 0], y: [0, 0], z: [0, 0] },
  };
}

describe('B4 layout collides at the drawn radius', () => {
  it('no two nodes of the fixture graph overlap', () => {
    expect(overlaps(layout(build(sampleSources())))).toEqual([]);
  });
  it('no two nodes of a dense hub overlap', () => {
    expect(overlaps(layout(dense()))).toEqual([]);
  });
  it('stays deterministic', () => {
    expect(layout(dense())).toEqual(layout(dense()));
  });
});
