import { describe, expect, it } from 'vitest';
import { ROOT_ID, SECTION_IDS, sectionNodeId } from '../../src/guide/kinds';
import type { Graph } from '../../src/guide/schema';
import { clusterStats, HUB_RING_RADIUS, hubAnchor, nodeRadius } from '../../src/guide/spatial';
import { build } from '../guide/build';
import { layout } from '../guide/layout';
import { concept, sampleSources } from './fixtures';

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

/** The fixture with a crowded section (eight concepts in loop), all linked across sections. */
function crowded(): Graph {
  const s = sampleSources();
  const loop = s.config.sections.find((x) => x.id === 'loop');
  for (let i = 0; i < 8; i++) {
    const id = `extra-${i}`;
    s.authored.push(concept(id, { related: [{ to: 'kernel', why: 'pulls across' }] }));
    loop?.members.push(id);
  }
  return layout(build(s));
}

describe('layout (plan D8)', () => {
  const g = layout(build(sampleSources()));
  const at = (id: string) => g.nodes.find((n) => n.id === id);

  it('pins the root at the centre and each hub on its ring anchor', () => {
    expect(at(ROOT_ID)).toMatchObject({ x: 0, y: 0, z: 0 });
    for (const s of SECTION_IDS) {
      const hub = at(sectionNodeId(s));
      expect(hub && { x: hub.x, y: hub.y, z: hub.z }).toEqual(hubAnchor(s));
    }
  });
  it('spaces the hubs evenly on the ring, section 01 at the top', () => {
    expect(hubAnchor('start')).toEqual({ x: 0, y: HUB_RING_RADIUS, z: 50 });
    const d = (a: (typeof SECTION_IDS)[number], b: (typeof SECTION_IDS)[number]) => {
      const p = hubAnchor(a);
      const q = hubAnchor(b);
      return Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
    };
    expect(d('start', 'personality')).toBeGreaterThan(250);
  });
  it('keeps every section cluster apart: hubs at least 4 cluster radii from each other', () => {
    for (const graph of [g, crowded()]) {
      const stats = clusterStats(graph);
      expect(stats.separated).toBe(true);
      expect(stats.minHubDistance).toBeGreaterThanOrEqual(4 * stats.maxClusterRadius);
    }
  });
  it('keeps each concept near its own hub, even when it links across sections', () => {
    for (const n of crowded().nodes) {
      if (n.kind !== 'concept' || n.section === undefined) continue;
      const hub = hubAnchor(n.section);
      expect(Math.hypot(n.x - hub.x, n.y - hub.y, n.z - hub.z)).toBeLessThan(65);
    }
  });
  it('no two meshes overlap', () => {
    expect(overlaps(g)).toEqual([]);
    expect(overlaps(crowded())).toEqual([]);
  });
  it('stays deterministic', () => {
    expect(crowded()).toEqual(crowded());
  });
});
