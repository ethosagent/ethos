import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { build, type GuideSources } from '../guide/build';
import { emitGraphTs, emitGuideMd } from '../guide/emit';
import { layout } from '../guide/layout';
import { sampleSources } from './fixtures';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function run(s: GuideSources) {
  const g = layout(build(s));
  return { g, ts: emitGraphTs(g), md: emitGuideMd(g) };
}

function reversed<T>(a: T[]): T[] {
  return [...a].reverse();
}

describe('determinism', () => {
  it('a: two runs give byte-identical output', () => {
    const a = run(sampleSources());
    const b = run(sampleSources());
    expect(a.ts).toBe(b.ts);
    expect(a.md).toBe(b.md);
    expect(
      a.ts.startsWith("import type { Graph } from '../schema';\nexport const GRAPH: Graph = {"),
    ).toBe(true);
  });
  it('b: input order does not change the output', () => {
    const s = sampleSources();
    const shuffled: GuideSources = {
      ...s,
      packages: reversed(s.packages),
      layers: s.layers,
      personalities: reversed(s.personalities),
      pages: reversed(s.pages),
      authored: reversed(s.authored),
      config: {
        ...s.config,
        extensions: reversed(s.config.extensions),
        tools: reversed(s.config.tools),
        docs: reversed(s.config.docs),
        personalities: reversed(s.config.personalities),
      },
    };
    const a = run(s);
    const b = run(shuffled);
    expect(b.ts).toBe(a.ts);
    expect(b.md).toBe(a.md);
  });
  it('c: every node has a finite z and the z spread is above zero', () => {
    const { g } = run(sampleSources());
    for (const n of g.nodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
      expect(Number.isFinite(n.z)).toBe(true);
      expect(Math.round(n.z * 10)).toBeCloseTo(n.z * 10, 6);
    }
    const zs = g.nodes.map((n) => n.z);
    expect(Math.max(...zs) - Math.min(...zs)).toBeGreaterThan(0);
    expect(g.bounds.z[1] - g.bounds.z[0]).toBeGreaterThan(0);
    expect(g.bounds.z[0]).toBe(Math.min(...zs));
  });
  it('guide.md lists the tour, every node and grouped neighbours', () => {
    const { md } = run(sampleSources());
    expect(md).toContain('## Tour');
    expect(md).toContain('### What it is');
    expect(md).toContain('## Concepts');
    expect(md).toContain('#### Depends on');
    expect(md).toContain('#### Used by');
  });
  // Opt-in only. The real monorepo is NOT part of root `pnpm test`: a package that gains a
  // dependency must not fail core CI. The docs build is the enforcer: `prebuild` and `typecheck`
  // run `tsx scripts/generate-guide.ts` on the live repo (V1-V15), and the docs CI job runs both.
  it.skipIf(!process.env.ETHOS_GUIDE_REAL)(
    'd: the real repo builds inside the caps',
    async () => {
      const { generateGuide } = await import('../generate-guide');
      const out = generateGuide(REPO);
      expect(out.graph.nodes.length).toBeLessThanOrEqual(160);
      expect(out.graph.edges.length).toBeLessThanOrEqual(400);
      expect(generateGuide(REPO).graphTs).toBe(out.graphTs);
    },
    60_000,
  );
});
