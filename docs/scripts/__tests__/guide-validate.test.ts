import { describe, expect, it } from 'vitest';
import type { Graph } from '../../src/guide/schema';
import { tourWords } from '../../src/guide/tour';
import { build, type GuideSources } from '../guide/build';
import { layout } from '../guide/layout';
import { CAPS, CHECKS, GuideValidationError, TOUR_MINUTES, validate } from '../guide/validate';
import { sampleSources } from './fixtures';

function fresh(): { g: Graph; s: GuideSources } {
  const s = sampleSources();
  return { g: layout(build(s)), s };
}

/** Run one check against a mutated copy and return the error it throws. */
function failure(id: string, mutate: (g: Graph, s: GuideSources) => void): GuideValidationError {
  const { g, s } = fresh();
  mutate(g, s);
  const check = CHECKS.find((c) => c.id === id);
  if (!check) throw new Error(`unknown check ${id}`);
  try {
    check.run(g, s);
  } catch (e) {
    if (e instanceof GuideValidationError) return e;
    throw e;
  }
  throw new Error(`${id} did not fail`);
}

const concept = (g: Graph, id = 'tools') => {
  const n = g.nodes.find((x) => x.id === id);
  if (!n) throw new Error(id);
  return n;
};

describe('baseline', () => {
  it('a valid graph passes every check', () => {
    const { g, s } = fresh();
    expect(() => validate(g, s)).not.toThrow();
    expect(CHECKS.map((c) => c.id)).toEqual(Array.from({ length: 15 }, (_, i) => `V${i + 1}`));
    const m = tourWords(g, 0) / 200;
    expect(m).toBeGreaterThanOrEqual(TOUR_MINUTES.min);
    expect(m).toBeLessThanOrEqual(TOUR_MINUTES.max);
  });
  it('names the check and the node in the message', () => {
    const e = failure('V3', (g) => {
      g.edges.push({ source: 'tools', target: 'ghost', kind: 'relates', why: 'x' });
    });
    expect(e.check).toBe('V3');
    expect(e.message).toMatch(/^\[V3\].*ghost/);
  });
});

describe('V1 schema', () => {
  it('rejects a graph the schema rejects', () => {
    const e = failure('V1', (g) => {
      concept(g).summary = '';
    });
    expect(e.message).toMatch(/nodes\.\d+\.summary/);
  });
});
describe('V2 unique ids', () => {
  it('rejects a duplicate node id', () => {
    const e = failure('V2', (g) => {
      g.nodes.push({ ...concept(g) });
    });
    expect(e.message).toContain('tools');
  });
  it('rejects two nodes with the same title, ignoring case', () => {
    const e = failure('V2', (g) => {
      concept(g, 'memory').title = 'TOOLS';
    });
    expect(e.message).toMatch(/share the title "(TOOLS|Tools)"/);
  });
});
describe('V3 edge endpoints', () => {
  it('rejects a dangling edge', () => {
    failure('V3', (g) => {
      g.edges.push({ source: 'ghost', target: 'tools', kind: 'relates', why: 'x' });
    });
  });
  it('rejects a self loop', () => {
    failure('V3', (g) => {
      g.edges.push({ source: 'tools', target: 'tools', kind: 'relates', why: 'x' });
    });
  });
});
describe('V4 orphans', () => {
  it('rejects a node with no edges', () => {
    const e = failure('V4', (g) => {
      g.nodes.push({ ...concept(g), id: 'lonely' });
    });
    expect(e.message).toContain('lonely');
  });
});
describe('V5 tour', () => {
  it('rejects an unknown step node', () => {
    failure('V5', (g) => {
      const step = g.tour.steps[0];
      if (step) step.node = 'ghost';
    });
  });
  it('rejects an unknown highlight', () => {
    failure('V5', (g) => {
      const step = g.tour.steps[0];
      if (step) step.highlight = ['ghost'];
    });
  });
  it('rejects an unknown chapter', () => {
    failure('V5', (g) => {
      const step = g.tour.steps[0];
      if (step) step.chapter = 'ghost';
    });
  });
  it('rejects fewer than 8 steps and more than 12', () => {
    const e = failure('V5', (g) => {
      g.tour.steps.length = 7;
    });
    expect(e.message).toMatch(/7 steps; it needs 8 to 12/);
    failure('V5', (g) => {
      const first = g.tour.steps[0];
      if (first) for (let i = 0; i < 3; i++) g.tour.steps.push({ ...first });
    });
  });
  it('rejects a reading time outside the window', () => {
    const e = failure('V5', (g) => {
      for (const st of g.tour.steps) st.text = 'short';
    });
    expect(e.message).toMatch(/minutes/);
  });
});
describe('V6 hrefs', () => {
  it('rejects a docs link to a missing page', () => {
    const e = failure('V6', (g) => {
      concept(g).docs = { label: 'x', href: '/docs/nope' };
    });
    expect(e.message).toContain('/docs/nope');
  });
  it('strips the fragment before resolving', () => {
    const { g, s } = fresh();
    concept(g).docs = { label: 'x', href: '/docs/using/tools#tool-list' };
    expect(() => CHECKS[5]?.run(g, s)).not.toThrow();
  });
  it('rejects a bad link inside a body or a tour step', () => {
    failure('V6', (g) => {
      concept(g).body = 'See [it](/docs/missing).';
    });
    failure('V6', (g) => {
      const step = g.tour.steps[0];
      if (step) step.text = '[x](/docs/missing)';
    });
  });
  it('rejects a snippet source page that does not exist', () => {
    failure('V6', (g) => {
      const n = concept(g, 'agent-loop');
      if (n.snippet) n.snippet.from = '/docs/missing';
    });
  });
  it('rejects a github link outside the repo', () => {
    failure('V6', (g) => {
      concept(g).links = [{ label: 'x', href: 'https://github.com/other/repo/x' }];
    });
  });
  it('checks where-hrefs, lead links and glossary term links', () => {
    failure('V6', (g) => {
      concept(g).where = [{ path: 'x', href: 'https://example.com/x', why: 'x' }];
    });
    failure('V6', (g) => {
      concept(g).lead = 'See [x](/docs/missing).';
    });
    const e = failure('V6', (g) => {
      const t = concept(g, 'glossary').terms?.[0];
      if (t) t.text = 'See [x](/docs/missing).';
    });
    expect(e.message).toContain('term "Memory"');
  });
});
describe('V7 reserved ids', () => {
  it('rejects tour-3 and index', () => {
    failure('V7', (g) => {
      concept(g).id = 'tour-3';
    });
    failure('V7', (g) => {
      concept(g).id = 'index';
    });
  });
});
describe('V8 caps', () => {
  it('rejects more nodes than CAPS.nodes', () => {
    const e = failure('V8', (g) => {
      for (let i = 0; i < CAPS.nodes; i++) g.nodes.push({ ...concept(g), id: `extra-${i}` });
    });
    expect(e.message).toMatch(new RegExp(`nodes: \\d+ exceeds the cap of ${CAPS.nodes}`));
  });
  it('rejects more edges than CAPS.edges', () => {
    const e = failure('V8', (g) => {
      for (let i = 0; i <= CAPS.edges; i++)
        g.edges.push({ source: 'tools', target: 'agent-loop', kind: 'relates', why: `w${i}` });
    });
    expect(e.message).toMatch(new RegExp(`edges: \\d+ exceeds the cap of ${CAPS.edges}`));
  });
  it('rejects a node with more than 30 links, naming the constant', () => {
    const e = failure('V8', (g) => {
      for (let i = 0; i < 31; i++) {
        g.edges.push({ source: 'tools', target: 'agent-loop', kind: 'relates', why: `w${i}` });
      }
    });
    expect(e.message).toMatch(/agent-loop" has \d+ links; the cap is 30/);
    expect(e.message).toContain('CAPS.degree in docs/scripts/guide/validate.ts');
  });
  it('rejects more concepts than CAPS.concepts', () => {
    const e = failure('V8', (g) => {
      for (let i = 0; i < CAPS.concepts; i++) g.nodes.push({ ...concept(g), id: `c-${i}` });
      g.nodes.length = Math.min(g.nodes.length, CAPS.nodes);
    });
    expect(e.message).toMatch(/concept nodes/);
  });
});
describe('V9 sections', () => {
  it('rejects a missing section', () => {
    const e = failure('V9', (_g, s) => {
      s.config.sections = s.config.sections.filter((x) => x.id !== 'safety');
    });
    expect(e.message).toContain('"safety" is missing');
  });
  it('rejects a duplicate section', () => {
    failure('V9', (_g, s) => {
      const first = s.config.sections[0];
      if (first) s.config.sections.push({ ...first });
    });
  });
  it('rejects a member with no node file', () => {
    const e = failure('V9', (_g, s) => s.config.sections[0]?.members.push('ghost'));
    expect(e.message).toContain('docs/guide/nodes/ghost.md');
  });
  it('rejects a concept in two sections, and one in none', () => {
    const two = failure('V9', (_g, s) => s.config.sections[1]?.members.push('glossary'));
    expect(two.message).toMatch(/glossary.*two sections/);
    const none = failure('V9', (_g, s) => {
      for (const sec of s.config.sections) sec.members = sec.members.filter((m) => m !== 'kernel');
      s.config.sections = s.config.sections.map((sec) =>
        sec.members.length === 0 ? { ...sec, members: ['memory'] } : sec,
      );
      const loop = s.config.sections.find((x) => x.id === 'loop');
      if (loop) loop.members = ['agent-loop'];
    });
    expect(none.message).toMatch(/kernel.*no section/);
  });
  it('rejects a where-path that is not in the repo', () => {
    const e = failure('V9', (_g, s) => {
      s.authored[0]?.where.push({ path: 'packages/ghost', why: 'x', type: 'missing' });
    });
    expect(e.message).toContain('packages/ghost');
  });
});
describe('V10 order', () => {
  it('rejects unsorted nodes', () => {
    failure('V10', (g) => g.nodes.reverse());
  });
  it('rejects unsorted edges', () => {
    failure('V10', (g) => g.edges.reverse());
  });
});
describe('V11 snippets', () => {
  it('accepts whitespace differences', () => {
    const { g, s } = fresh();
    expect(() => CHECKS[10]?.run(g, s)).not.toThrow();
  });
  it('rejects code that is not in the source page', () => {
    const e = failure('V11', (g) => {
      const n = concept(g, 'agent-loop');
      if (n.snippet) n.snippet.code = 'ethos nothing-like-this';
    });
    expect(e.message).toContain('agent-loop');
  });
});
describe('V12 docs and source', () => {
  it('rejects docs: null on a concept or the root (the schema allows it)', () => {
    const e = failure('V12', (g) => {
      concept(g).docs = null;
    });
    expect(e.message).toContain('tools');
    failure('V12', (g) => {
      concept(g, 'overview').docs = null;
    });
  });
  it('allows a section hub without docs when it has a source', () => {
    const { g, s } = fresh();
    concept(g, 'section-loop').docs = null;
    expect(() => CHECKS.find((c) => c.id === 'V12')?.run(g, s)).not.toThrow();
  });
  it('rejects a node with neither docs nor source', () => {
    failure('V12', (g) => {
      const n = concept(g, 'section-loop');
      n.docs = null;
      n.source = undefined;
    });
  });
});
describe('V13 edge why', () => {
  it('rejects an empty why', () => {
    failure('V13', (g) => {
      const e = g.edges[0];
      if (e) e.why = '  ';
    });
  });
});
describe('V15 glossary terms', () => {
  it('rejects a term named like a node that does not link to it', () => {
    const e = failure('V15', (g) => {
      const t = concept(g, 'glossary').terms?.[0];
      if (t) t.see = undefined;
    });
    expect(e.message).toMatch(/term "Memory" has its own node; add `see: memory`/);
  });
  it('rejects a term defined twice', () => {
    const e = failure('V15', (g) => {
      concept(g, 'glossary').terms?.push({ term: 'turn', text: 'Again.' });
    });
    expect(e.message).toContain('twice');
  });
});
describe('V3 term targets', () => {
  it('rejects a term that points at a missing node', () => {
    const e = failure('V3', (g) => {
      const t = concept(g, 'glossary').terms?.[1];
      if (t) t.see = 'ghost';
    });
    expect(e.message).toContain('term "Turn"');
  });
});
describe('V14 chapters', () => {
  it('rejects fewer than 3 chapters', () => {
    failure('V14', (g) => {
      g.tour.chapters.length = 2;
    });
  });
  it('rejects duplicate chapter ids', () => {
    failure('V14', (g) => {
      const c = g.tour.chapters[1];
      if (c) c.id = 'what';
    });
  });
  it('rejects an unused chapter', () => {
    failure('V14', (g) => {
      g.tour.chapters.push({ id: 'extra', title: 'Extra' });
    });
  });
  it('rejects steps that are not grouped in chapter order', () => {
    failure('V14', (g) => {
      const a = g.tour.steps[0];
      const b = g.tour.steps[9];
      if (a && b) [a.chapter, b.chapter] = [b.chapter, a.chapter];
    });
  });
});
