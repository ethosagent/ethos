import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EDGE_KINDS,
  EDGE_LABELS,
  EdgeSchema,
  GraphSchema,
  KIND_STYLE,
  NODE_KINDS,
  NodeSchema,
  RESERVED_IDS,
  SECTION_IDS,
  SECTION_TOKEN,
  TourSchema,
  TourStepSchema,
} from '../schema';

const here = dirname(fileURLToPath(import.meta.url));

function node(over: Record<string, unknown> = {}) {
  return {
    id: 'agent-loop',
    kind: 'concept',
    section: 'loop',
    title: 'Agent loop',
    lead: 'The engine behind every reply.',
    summary: 'One turn: prompt, model, tools, result.',
    body: 'The loop drains to exhaustion.',
    where: [],
    docs: { label: 'Architecture in 90 seconds', href: '/docs/getting-started/architecture' },
    links: [],
    x: 0,
    y: 0,
    z: 0,
    weight: 1,
    ...over,
  };
}

function tour(chapters = 3) {
  return {
    chapters: Array.from({ length: chapters }, (_, i) => ({ id: `c${i}`, title: `Chapter ${i}` })),
    steps: [{ node: 'agent-loop', chapter: 'c0', title: 'The loop', text: 'It runs a turn.' }],
  };
}

function graph(over: Record<string, unknown> = {}) {
  return {
    version: 3,
    nodes: [node(), node({ id: 'memory', title: 'Memory' })],
    edges: [
      {
        source: 'agent-loop',
        target: 'memory',
        kind: 'relates',
        why: 'The loop reads and writes memory.',
      },
    ],
    tour: tour(),
    bounds: { x: [0, 1], y: [0, 1], z: [0, 1] },
    ...over,
  };
}

function issuePaths(r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) {
  return (r.error?.issues ?? []).map((i) => i.path.join('.'));
}

describe('GraphSchema', () => {
  it('parses a minimal valid graph', () => {
    expect(GraphSchema.safeParse(graph()).success).toBe(true);
  });

  it('rejects a wrong version', () => {
    expect(GraphSchema.safeParse(graph({ version: 1 })).success).toBe(false);
  });

  it('rejects a bad id and reports its path', () => {
    for (const id of ['Agent', 'a', '-x', 'has space', 'x'.repeat(49)]) {
      const r = GraphSchema.safeParse(graph({ nodes: [node({ id })] }));
      expect(r.success, id).toBe(false);
      expect(issuePaths(r), id).toContain('nodes.0.id');
    }
  });

  it('rejects reserved ids, including tour-<n>', () => {
    for (const id of [
      'tour',
      'tour-3',
      'tour-intro',
      'index',
      'index-heading',
      'tour-heading',
      'map',
      'nodes',
      '__docusaurus',
    ]) {
      const r = NodeSchema.safeParse(node({ id }));
      expect(r.success, id).toBe(false);
      expect(issuePaths(r), id).toContain('id');
    }
    expect(RESERVED_IDS).toEqual(expect.arrayContaining(['tour', 'index', 'map', 'nodes']));
    expect(RESERVED_IDS).toContain('index-heading');
    // `tourism` and `kind-tool` are not page anchors, so they stay legal.
    expect(NodeSchema.safeParse(node({ id: 'tourism' })).success).toBe(true);
    expect(NodeSchema.safeParse(node({ id: 'kind-tool' })).success).toBe(true);
  });

  it('requires a section on a concept and a hub, and forbids one on the root', () => {
    const { section: _drop, ...noSection } = node();
    const bad = NodeSchema.safeParse(noSection);
    expect(bad.success).toBe(false);
    expect(issuePaths(bad)).toContain('section');
    expect(NodeSchema.safeParse(node({ section: 'personalities' })).success).toBe(false);
    const root = { ...noSection, id: 'overview', kind: 'root', members: ['section-loop'] };
    expect(NodeSchema.safeParse(root).success).toBe(true);
    expect(NodeSchema.safeParse({ ...root, section: 'loop' }).success).toBe(false);
    expect(NodeSchema.safeParse({ ...root, members: undefined }).success).toBe(false);
  });

  it('a section hub needs its number and members; number and members are hub-only', () => {
    const hub = node({ id: 'section-loop', kind: 'section', number: 3, members: ['agent-loop'] });
    expect(NodeSchema.safeParse(hub).success).toBe(true);
    expect(issuePaths(NodeSchema.safeParse({ ...hub, number: undefined }))).toContain('number');
    expect(NodeSchema.safeParse({ ...hub, number: 8 }).success).toBe(false);
    expect(issuePaths(NodeSchema.safeParse(node({ number: 3 })))).toContain('number');
    expect(issuePaths(NodeSchema.safeParse(node({ members: ['x-y'] })))).toContain('members');
  });

  it('a concept needs a lead and a summary', () => {
    expect(issuePaths(NodeSchema.safeParse(node({ summary: undefined })))).toContain('summary');
    expect(issuePaths(NodeSchema.safeParse(node({ lead: '' })))).toContain('lead');
    expect(NodeSchema.safeParse(node({ lead: 'x'.repeat(241) })).success).toBe(false);
  });

  it('glossary terms: MarkdownLite text, a node id in `see`, concept only', () => {
    const term = { term: 'Turn', text: 'One `message` in.', see: 'agent-loop' };
    expect(NodeSchema.safeParse(node({ terms: [term] })).success).toBe(true);
    expect(NodeSchema.safeParse(node({ terms: [{ ...term, see: 'Bad Id' }] })).success).toBe(false);
    expect(NodeSchema.safeParse(node({ terms: [{ ...term, text: '<b>x</b>' }] })).success).toBe(
      false,
    );
    const hub = node({
      id: 'section-loop',
      kind: 'section',
      number: 3,
      members: [],
      terms: [term],
    });
    expect(issuePaths(NodeSchema.safeParse(hub))).toContain('terms');
  });

  it('where entries: a repo-relative path and a GitHub href', () => {
    const w = {
      path: 'packages/core',
      href: 'https://github.com/ethosagent/ethos/tree/main/packages/core',
      why: 'Core',
    };
    expect(NodeSchema.safeParse(node({ where: [w] })).success).toBe(true);
    for (const bad of [
      { ...w, path: '/etc/passwd' },
      { ...w, path: 'a/../../x' },
      { ...w, href: '/docs/x' },
      { ...w, why: '' },
    ]) {
      expect(NodeSchema.safeParse(node({ where: [bad] })).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('rejects MarkdownLite that holds a heading, HTML or an image', () => {
    for (const body of ['# Title', 'ok\n## Sub', 'a <b>bold</b>', 'x ![alt](/a.png)']) {
      const r = NodeSchema.safeParse(node({ body }));
      expect(r.success, body).toBe(false);
      expect(issuePaths(r), body).toContain('body');
    }
    expect(NodeSchema.safeParse(node({ body: '- a\n- **b** `c` [d](/docs/x#y)' })).success).toBe(
      true,
    );
  });

  it('B5: accepts < inside a code span and rejects raw HTML outside one', () => {
    for (const body of ['Returns `Promise<void>` always.', 'a `<b>` tag in code']) {
      expect(NodeSchema.safeParse(node({ body })).success, body).toBe(true);
    }
    for (const body of ['Use <b>bold</b> here', 'both `Promise<void>` and <i>x</i>']) {
      const r = NodeSchema.safeParse(node({ body }));
      expect(r.success, body).toBe(false);
      expect(issuePaths(r), body).toContain('body');
    }
    const step = TourStepSchema.safeParse({
      node: 'agent-loop',
      chapter: 'c0',
      title: 'T',
      text: 'It returns `Promise<void>`.',
    });
    expect(step.success).toBe(true);
  });

  it('rejects a MarkdownLite link whose href breaks the Link rule', () => {
    for (const href of ['http://evil.example/x', 'javascript:alert(1)', '//evil.example', '/api']) {
      const r = NodeSchema.safeParse(node({ body: `see [x](${href})` }));
      expect(r.success, href).toBe(false);
    }
    const ok = 'see [x](https://github.com/ethosagent/ethos/tree/main/packages/core)';
    expect(NodeSchema.safeParse(node({ body: ok })).success).toBe(true);
  });

  it('enforces length limits', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['summary', { summary: 'x'.repeat(161) }],
      ['title', { title: 'x'.repeat(61) }],
      ['body', { body: 'x'.repeat(1201) }],
    ];
    for (const [path, over] of cases) {
      const r = NodeSchema.safeParse(node(over));
      expect(r.success, path).toBe(false);
      expect(issuePaths(r), path).toContain(path);
    }
    expect(NodeSchema.safeParse(node({ summary: 'x'.repeat(160) })).success).toBe(true);
  });

  it('rejects a snippet over 400 chars, a bad lang, and a non-docs `from`', () => {
    const snip = (over: Record<string, unknown>) => ({
      lang: 'bash',
      code: 'pnpm dev',
      from: '/docs/getting-started/install',
      ...over,
    });
    expect(NodeSchema.safeParse(node({ snippet: snip({}) })).success).toBe(true);
    const long = NodeSchema.safeParse(node({ snippet: snip({ code: 'x'.repeat(401) }) }));
    expect(long.success).toBe(false);
    expect(issuePaths(long)).toContain('snippet.code');
    expect(NodeSchema.safeParse(node({ snippet: snip({ lang: 'rust' }) })).success).toBe(false);
    expect(NodeSchema.safeParse(node({ snippet: snip({ from: 'https://x.test' }) })).success).toBe(
      false,
    );
  });

  it('limits links to 5 and validates every href', () => {
    const l = (i: number) => ({ label: `Page ${i}`, href: `/docs/page-${i}` });
    expect(NodeSchema.safeParse(node({ links: [1, 2, 3, 4, 5].map(l) })).success).toBe(true);
    expect(NodeSchema.safeParse(node({ links: [1, 2, 3, 4, 5, 6].map(l) })).success).toBe(false);
    expect(NodeSchema.safeParse(node({ docs: { label: 'x', href: '/blog/x' } })).success).toBe(
      false,
    );
    expect(NodeSchema.safeParse(node({ docs: null })).success).toBe(true);
  });

  it('accepts a source link only on the GitHub prefix', () => {
    const good = {
      label: 'View source on GitHub',
      href: 'https://github.com/ethosagent/ethos/tree/main/packages/core',
    };
    expect(NodeSchema.safeParse(node({ source: good })).success).toBe(true);
    expect(
      NodeSchema.safeParse(node({ source: { label: 'x', href: 'https://example.com/x' } })).success,
    ).toBe(false);
  });

  it('rejects an unknown node kind, a removed field, and non-finite coordinates', () => {
    expect(NodeSchema.safeParse(node({ kind: 'personality' })).success).toBe(false);
    expect(NodeSchema.safeParse(node({ origin: 'authored' })).success).toBe(false);
    expect(NodeSchema.safeParse(node({ z: Number.NaN })).success).toBe(false);
    expect(NodeSchema.safeParse(node({ x: Number.POSITIVE_INFINITY })).success).toBe(false);
  });

  it('rejects unknown keys so a typo cannot slip through', () => {
    expect(NodeSchema.safeParse(node({ sumary: 'typo' })).success).toBe(false);
  });
});

describe('EdgeSchema', () => {
  const edge = (over: Record<string, unknown> = {}) => ({
    source: 'agent-loop',
    target: 'memory',
    kind: 'relates',
    why: 'because',
    ...over,
  });

  it('rejects an edge without why, an empty why, and an over-long why', () => {
    const { why: _why, ...noWhy } = edge();
    expect(EdgeSchema.safeParse(noWhy).success).toBe(false);
    expect(EdgeSchema.safeParse(edge({ why: '' })).success).toBe(false);
    const r = EdgeSchema.safeParse(edge({ why: 'x'.repeat(101) }));
    expect(r.success).toBe(false);
    expect(issuePaths(r)).toContain('why');
    expect(EdgeSchema.safeParse(edge({ why: 'x'.repeat(100) })).success).toBe(true);
  });

  it('rejects an unknown edge kind and a bad endpoint id', () => {
    expect(EdgeSchema.safeParse(edge({ kind: 'depends-on' })).success).toBe(false);
    expect(EdgeSchema.safeParse(edge({ source: 'Bad Id' })).success).toBe(false);
  });

  it('requires a weight on a connects edge and allows it nowhere else', () => {
    const c = edge({ source: 'section-loop', target: 'section-models', kind: 'connects' });
    expect(EdgeSchema.safeParse(c).success).toBe(false);
    expect(EdgeSchema.safeParse({ ...c, weight: 2 }).success).toBe(true);
    expect(EdgeSchema.safeParse({ ...c, weight: 0 }).success).toBe(false);
    expect(EdgeSchema.safeParse(edge({ weight: 1 })).success).toBe(false);
  });

  it('reports a missing why with the graph path', () => {
    const g = graph({ edges: [{ source: 'agent-loop', target: 'memory', kind: 'relates' }] });
    const r = GraphSchema.safeParse(g);
    expect(r.success).toBe(false);
    expect(issuePaths(r)).toContain('edges.0.why');
  });
});

describe('TourSchema', () => {
  it('accepts 3 to 5 chapters and rejects 2 or 6', () => {
    for (const n of [3, 4, 5]) expect(TourSchema.safeParse(tour(n)).success, `${n}`).toBe(true);
    for (const n of [2, 6]) {
      const r = TourSchema.safeParse(tour(n));
      expect(r.success, `${n}`).toBe(false);
      expect(issuePaths(r), `${n}`).toContain('chapters');
    }
  });

  it('rejects a bad chapter id, a long chapter title, and a long step text', () => {
    const base = tour();
    expect(
      TourSchema.safeParse({
        ...base,
        chapters: [{ id: 'Bad', title: 't' }, ...base.chapters.slice(1)],
      }).success,
    ).toBe(false);
    expect(
      TourSchema.safeParse({
        ...base,
        chapters: [{ id: 'c0', title: 'x'.repeat(41) }, ...base.chapters.slice(1)],
      }).success,
    ).toBe(false);
    const step = { ...base.steps[0], text: 'x'.repeat(701) };
    const r = TourSchema.safeParse({ ...base, steps: [step] });
    expect(r.success).toBe(false);
    expect(issuePaths(r)).toContain('steps.0.text');
  });

  it('caps highlight at 6 ids', () => {
    const base = tour();
    const hl = (n: number) => Array.from({ length: n }, (_, i) => `node-${i}`);
    expect(
      TourSchema.safeParse({ ...base, steps: [{ ...base.steps[0], highlight: hl(6) }] }).success,
    ).toBe(true);
    expect(
      TourSchema.safeParse({ ...base, steps: [{ ...base.steps[0], highlight: hl(7) }] }).success,
    ).toBe(false);
  });
});

describe('EDGE_LABELS', () => {
  it('has an outgoing and an incoming label for every EdgeKind', () => {
    for (const kind of EDGE_KINDS) {
      const entry = EDGE_LABELS[kind];
      expect(entry, kind).toBeDefined();
      expect(entry.outgoing.length, kind).toBeGreaterThan(0);
      expect(entry.incoming.length, kind).toBeGreaterThan(0);
    }
    expect(Object.keys(EDGE_LABELS).sort()).toEqual([...EDGE_KINDS].sort());
  });

  it('matches the labels in the click-panel spec', () => {
    expect(EDGE_LABELS['part-of']).toEqual({ outgoing: 'Part of', incoming: 'Contains' });
    expect(EDGE_LABELS.connects.outgoing).toBe('Connected sections');
    expect(EDGE_LABELS.relates).toEqual({ outgoing: 'Related', incoming: 'Related' });
  });
});

describe('KIND_STYLE and SECTION_TOKEN', () => {
  it('has a label and a shape for every NodeKind', () => {
    for (const kind of NODE_KINDS) {
      expect(KIND_STYLE[kind].label.length, kind).toBeGreaterThan(0);
    }
    expect(KIND_STYLE.section.shape).not.toBe(KIND_STYLE.concept.shape);
  });

  it('has one distinct guide token per section, never a personality accent (plan D8)', () => {
    const tokens = SECTION_IDS.map((s) => SECTION_TOKEN[s]);
    expect(new Set(tokens).size).toBe(SECTION_IDS.length);
    for (const t of tokens) {
      expect(t).toMatch(/^--ethos-guide-section-[a-z]+$/);
      expect(t).not.toContain('accent');
    }
  });

  it('defines every section token in custom.css, once for light and once for dark', () => {
    const css = readFileSync(join(here, '../../css/custom.css'), 'utf8');
    const dark = css.indexOf('[data-theme="dark"]');
    expect(dark).toBeGreaterThan(0);
    const light = css.slice(0, dark);
    const darkBlock = css.slice(dark);
    const values = new Set<string>();
    for (const s of SECTION_IDS) {
      const token = SECTION_TOKEN[s];
      const l = new RegExp(`${token}:\\s*(#[0-9a-f]{6});`).exec(light)?.[1];
      const d = new RegExp(`${token}:\\s*(#[0-9a-f]{6});`).exec(darkBlock)?.[1];
      expect(l, `${token} (light)`).toBeDefined();
      expect(d, `${token} (dark)`).toBeDefined();
      expect(l).not.toBe(d);
      values.add(`${l}`);
    }
    // Seven clearly different colours in light mode, too.
    expect(values.size).toBe(SECTION_IDS.length);
  });
});

describe('zod-free tables', () => {
  it('kinds.ts imports nothing, so the client never bundles zod', () => {
    const src = readFileSync(join(here, '../kinds.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]zod/);
    expect(src).not.toMatch(/^import\s/m);
  });
});
