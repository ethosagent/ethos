import { describe, expect, it } from 'vitest';
import type { Graph } from '../../src/guide/schema';
import { tourWords } from '../../src/guide/tour';
import { build, type GuideSources } from '../guide/build';
import { layout } from '../guide/layout';
import { CHECKS, GuideValidationError, validate } from '../guide/validate';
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
    expect(m).toBeGreaterThanOrEqual(12);
    expect(m).toBeLessThanOrEqual(18);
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
  it('rejects fewer than 20 steps', () => {
    const e = failure('V5', (g) => {
      g.tour.steps.length = 19;
    });
    expect(e.message).toMatch(/19/);
  });
  it('rejects a reading time outside 12-18 minutes', () => {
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
  it('rejects more than 160 nodes', () => {
    const e = failure('V8', (g) => {
      for (let i = 0; i < 160; i++) g.nodes.push({ ...concept(g), id: `extra-${i}` });
    });
    expect(e.message).toMatch(/nodes: \d+ exceeds the cap of 160/);
  });
  it('rejects more than 400 edges', () => {
    const e = failure('V8', (g) => {
      for (let i = 0; i < 401; i++)
        g.edges.push({ source: 'tools', target: 'agent-loop', kind: 'relates', why: `w${i}` });
    });
    expect(e.message).toMatch(/edges: \d+ exceeds the cap of 400/);
  });
  it('rejects a node with more than 30 links', () => {
    const e = failure('V8', (g) => {
      for (let i = 0; i < 31; i++) {
        g.nodes.push({ ...concept(g), id: `leaf-${i}` });
        g.edges.push({ source: 'tools', target: `leaf-${i}`, kind: 'relates', why: 'x' });
      }
    });
    expect(e.message).toMatch(/tools.*\d+.*30/);
  });
  it('rejects a per-source cap (13 tools)', () => {
    const e = failure('V8', (g) => {
      for (let i = 0; i < 13; i++) g.nodes.push({ ...concept(g), id: `tool-x${i}`, kind: 'tool' });
    });
    expect(e.message).toMatch(/tool/);
  });
});
describe('V8 generated nodes warn instead of throwing', () => {
  const addLeaves = (g: Graph, hub: string, n: number) => {
    for (let i = 0; i < n; i++) {
      g.nodes.push({ ...concept(g), id: `leaf-${i}`, kind: 'doc' });
      g.edges.push({ source: hub, target: `leaf-${i}`, kind: 'relates', why: 'x' });
    }
  };
  const v8 = () => {
    const check = CHECKS.find((c) => c.id === 'V8');
    if (!check) throw new Error('no V8');
    return check;
  };
  it('a generated node over the degree cap warns, naming the file and constant, and does not throw', () => {
    const { g, s } = fresh();
    addLeaves(g, 'pkg-wiring', 31);
    const warnings: string[] = [];
    expect(() => v8().run(g, s, (m) => warnings.push(m))).not.toThrow();
    const w = warnings.find((m) => m.startsWith('pkg-wiring'));
    expect(w).toMatch(/pkg-wiring \d+ links \(cap 30/);
    expect(w).toContain('CAPS.degree in docs/scripts/guide/validate.ts');
  });
  it('more than 40 package and app nodes warns, and does not throw', () => {
    const { g, s } = fresh();
    for (let i = 0; i < 41; i++) g.nodes.push({ ...concept(g), id: `pkg-x${i}`, kind: 'package' });
    const warnings: string[] = [];
    expect(() => v8().run(g, s, (m) => warnings.push(m))).not.toThrow();
    expect(warnings.join('\n')).toMatch(
      /package and app nodes \d+ \(cap 40; KIND_CAPS in docs\/scripts\/guide\/validate\.ts\)/,
    );
  });
  it('an authored node over the degree cap still throws, and names the constant', () => {
    const e = failure('V8', (g) => addLeaves(g, 'tools', 31));
    expect(e.message).toContain('CAPS.degree in docs/scripts/guide/validate.ts');
  });
});
describe('V9 allowlists', () => {
  it('rejects a missing extension', () => {
    const e = failure('V9', (_g, s) => s.config.extensions.push('ghost-ext'));
    expect(e.message).toContain('ghost-ext');
  });
  it('rejects a missing personality', () => {
    failure('V9', (_g, s) => s.config.personalities.push('ghost'));
  });
  it('rejects a tool in no toolset', () => {
    const e = failure('V9', (_g, s) =>
      s.config.tools.push({
        name: 'nowhere',
        summary: 'x',
        docs: { label: 'x', href: '/docs/using/tools' },
      }),
    );
    expect(e.message).toContain('nowhere');
  });
  it('rejects a missing doc', () => {
    failure('V9', (_g, s) => s.config.docs.push('/docs/ghost'));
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
  it('rejects docs: null on a concept (the schema allows it)', () => {
    const e = failure('V12', (g) => {
      concept(g).docs = null;
    });
    expect(e.message).toContain('tools');
  });
  it('rejects docs: null on layer, personality, tool and doc nodes', () => {
    for (const id of [
      'layer-core',
      'personality-researcher',
      'tool-read-file',
      'doc-using-tools',
    ]) {
      failure('V12', (g) => {
        concept(g, id).docs = null;
      });
    }
  });
  it('rejects a node with neither docs nor source', () => {
    failure('V12', (g) => {
      const n = concept(g, 'pkg-core');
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
describe('V15 workspace summaries', () => {
  it('rejects a package, app or extension with the fallback summary', () => {
    const e = failure('V15', (g) => {
      concept(g, 'pkg-core').summary = 'Workspace package in `packages/core`.';
    });
    expect(e.message).toMatch(
      /pkg-core.*edit packages\/core\/package\.json and add a "description"/,
    );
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
      const b = g.tour.steps[10];
      if (a && b) [a.chapter, b.chapter] = [b.chapter, a.chapter];
    });
  });
});
