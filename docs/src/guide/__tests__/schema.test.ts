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
  TourSchema,
  TourStepSchema,
} from '../schema';

const here = dirname(fileURLToPath(import.meta.url));

function node(over: Record<string, unknown> = {}) {
  return {
    id: 'agent-loop',
    kind: 'concept',
    title: 'Agent loop',
    summary: 'One turn: prompt, model, tools, result.',
    body: 'The loop drains to exhaustion.',
    docs: { label: 'Architecture in 90 seconds', href: '/docs/getting-started/architecture' },
    links: [],
    meta: [],
    origin: 'authored',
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
    version: 2,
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
      'kind-tool',
      'kind-',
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
    // `tourism` and `kindred` are not page anchors, so they stay legal.
    expect(NodeSchema.safeParse(node({ id: 'tourism' })).success).toBe(true);
    expect(NodeSchema.safeParse(node({ id: 'kindred' })).success).toBe(true);
  });

  it('rejects docKind on a non-doc and requires it on a doc', () => {
    const bad = NodeSchema.safeParse(node({ docKind: 'how-to' }));
    expect(bad.success).toBe(false);
    expect(issuePaths(bad)).toContain('docKind');
    expect(NodeSchema.safeParse(node({ kind: 'doc' })).success).toBe(false);
    expect(NodeSchema.safeParse(node({ kind: 'doc', docKind: 'how-to' })).success).toBe(true);
    expect(NodeSchema.safeParse(node({ kind: 'doc', docKind: 'guide' })).success).toBe(false);
  });

  it('requires an accent on a personality node', () => {
    const bad = NodeSchema.safeParse(node({ kind: 'personality' }));
    expect(bad.success).toBe(false);
    expect(issuePaths(bad)).toContain('accent');
  });

  it('rejects accent on a non-personality and an unknown accent', () => {
    const bad = NodeSchema.safeParse(node({ accent: 'engineer' }));
    expect(bad.success).toBe(false);
    expect(issuePaths(bad)).toContain('accent');
    expect(NodeSchema.safeParse(node({ kind: 'personality', accent: 'engineer' })).success).toBe(
      true,
    );
    expect(NodeSchema.safeParse(node({ kind: 'personality', accent: 'purple' })).success).toBe(
      false,
    );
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
      ['subtitle', { subtitle: 'x'.repeat(81) }],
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

  it('rejects more than 6 meta rows, and over-long labels or values', () => {
    const row = (i: number) => ({ label: `L${i}`, value: 'v' });
    const seven = Array.from({ length: 7 }, (_, i) => row(i));
    const r = NodeSchema.safeParse(node({ meta: seven }));
    expect(r.success).toBe(false);
    expect(issuePaths(r)).toContain('meta');
    expect(NodeSchema.safeParse(node({ meta: seven.slice(0, 6) })).success).toBe(true);
    expect(
      NodeSchema.safeParse(node({ meta: [{ label: 'x'.repeat(21), value: 'v' }] })).success,
    ).toBe(false);
    expect(
      NodeSchema.safeParse(node({ meta: [{ label: 'l', value: 'x'.repeat(61) }] })).success,
    ).toBe(false);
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

  it('rejects an unknown node kind, origin, and non-finite coordinates', () => {
    expect(NodeSchema.safeParse(node({ kind: 'blob' })).success).toBe(false);
    expect(NodeSchema.safeParse(node({ origin: 'guessed' })).success).toBe(false);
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
    expect(EdgeSchema.safeParse(edge({ kind: 'likes' })).success).toBe(false);
    expect(EdgeSchema.safeParse(edge({ source: 'Bad Id' })).success).toBe(false);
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
    expect(EDGE_LABELS['depends-on']).toEqual({ outgoing: 'Depends on', incoming: 'Used by' });
    expect(EDGE_LABELS['uses-tool'].incoming).toBe('Used by personality');
    expect(EDGE_LABELS.relates).toEqual({ outgoing: 'Related', incoming: 'Related' });
  });
});

describe('KIND_STYLE', () => {
  it('has a style for every NodeKind with a unique shape and token pair', () => {
    const seen = new Set<string>();
    for (const kind of NODE_KINDS) {
      const s = KIND_STYLE[kind];
      expect(s, kind).toBeDefined();
      expect(s.label.length, kind).toBeGreaterThan(0);
      expect(s.token, kind).toMatch(/^--ethos-[a-z-]+$/);
      const pair = `${s.shape}/${s.token}`;
      expect(seen.has(pair), `${kind} duplicates ${pair}`).toBe(false);
      seen.add(pair);
    }
  });

  it('only names tokens that exist in custom.css, in both themes', () => {
    const css = readFileSync(join(here, '../../css/custom.css'), 'utf8');
    const dark = css.indexOf('[data-theme="dark"]');
    expect(dark).toBeGreaterThan(0);
    const light = css.slice(0, dark);
    const darkBlock = css.slice(dark);
    for (const kind of NODE_KINDS) {
      const token = KIND_STYLE[kind].token;
      expect(light, `${token} (light)`).toContain(`${token}:`);
      // A token defined once in :root and not redefined for dark inherits, which is fine.
      expect(light + darkBlock, `${token} (dark)`).toContain(`${token}:`);
    }
  });
});

describe('zod-free tables', () => {
  it('kinds.ts imports nothing, so the client never bundles zod', () => {
    const src = readFileSync(join(here, '../kinds.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"]zod/);
    expect(src).not.toMatch(/^import\s/m);
  });
});
