import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { build, type GuideSources } from '../guide/build';
import { emitGraphTs, emitGuideMd } from '../guide/emit';
import { layout } from '../guide/layout';
import { CAPS } from '../guide/validate';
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
      pages: reversed(s.pages),
      authored: reversed(s.authored).map((a) => ({ ...a, related: reversed(a.related) })),
      config: { ...s.config, sections: reversed(s.config.sections) },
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
  it('guide.md lists the tour, each section with its members, links and glossary', () => {
    const { md } = run(sampleSources());
    expect(md).toContain('## Tour');
    expect(md).toContain('### What it is');
    expect(md).toContain('## 03 Section loop\n');
    expect(md).toContain('In this section:\n\n- Agent loop: What agent-loop is, in plain words.');
    expect(md).toContain('Connected sections:');
    expect(md).toContain('Where it lives:');
    expect(md).toContain('- **Turn**: One message in, one reply out.');
    expect(md.indexOf('## 01 Section start')).toBeLessThan(
      md.indexOf('## 07 Section architecture'),
    );
  });
  // Opt-in only. The real content is NOT part of root `pnpm test`: a where-path that moves in
  // the repo must not fail core CI. The docs build is the enforcer: `prebuild` and `typecheck`
  // run `tsx scripts/generate-guide.ts` on the live repo (V1-V15), and the docs CI job runs both.
  it.skipIf(!process.env.ETHOS_GUIDE_REAL)(
    'd: the real repo builds inside the caps',
    async () => {
      const { generateGuide } = await import('../generate-guide');
      const out = generateGuide(REPO);
      expect(out.graph.nodes.length).toBeLessThanOrEqual(CAPS.nodes);
      expect(out.graph.edges.length).toBeLessThanOrEqual(CAPS.edges);
      expect(generateGuide(REPO).graphTs).toBe(out.graphTs);
    },
    60_000,
  );
});
