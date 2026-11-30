import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import GuideIndex from '../../components/Guide/GuideIndex';
import { EDGE_LABELS, KIND_STYLE, NODE_KINDS } from '../kinds';
import type { Graph, GraphNode } from '../schema';

const here = dirname(fileURLToPath(import.meta.url));

function A(props: { to: string; children?: ReactNode }) {
  return createElement('a', { href: props.to }, props.children);
}

function mk(id: string, kind: GraphNode['kind'], over: Partial<GraphNode> = {}): GraphNode {
  return {
    id,
    kind,
    title: `Title ${id}`,
    summary: `Summary of ${id}.`,
    body: `Body of ${id}.`,
    docs: { label: `Docs for ${id}`, href: `/docs/${id}` },
    links: [],
    meta: [],
    origin: 'generated',
    x: 0,
    y: 0,
    z: 0,
    weight: 1,
    ...over,
  };
}

const nodes: GraphNode[] = [
  mk('agent-loop', 'concept', {
    subtitle: 'The turn engine',
    body: 'First paragraph.\n\nSecond **paragraph**.',
    meta: [{ label: 'Rows', value: '3' }],
    snippet: { lang: 'ts', code: 'for await (const e of loop.run(x)) {}', from: '/docs/loop' },
    links: [{ label: 'Extra read', href: '/docs/extra' }],
    source: {
      label: 'Edit on GitHub',
      href: 'https://github.com/ethosagent/ethos/blob/main/docs/guide/nodes/agent-loop.md',
    },
    origin: 'authored',
  }),
  mk('researcher', 'personality', { accent: 'researcher', subtitle: 'claude-sonnet' }),
  mk('contracts', 'layer'),
  mk('core', 'package', { subtitle: '@ethosagent/core' }),
  mk('cli', 'app'),
  mk('llm-family', 'extension-family'),
  mk('llm-anthropic', 'extension'),
  mk('read-file', 'tool', { docs: null }),
  mk('docs-page', 'doc', { docKind: 'reference' }),
];

const graph: Graph = {
  version: 2,
  nodes,
  edges: [
    { source: 'core', target: 'contracts', kind: 'depends-on', why: 'workspace dependency' },
    { source: 'cli', target: 'core', kind: 'depends-on', why: 'cli imports core' },
    { source: 'agent-loop', target: 'core', kind: 'implements', why: 'core owns the loop' },
    { source: 'agent-loop', target: 'researcher', kind: 'relates', why: 'related one way' },
    { source: 'read-file', target: 'agent-loop', kind: 'relates', why: 'related other way' },
    { source: 'llm-anthropic', target: 'llm-family', kind: 'member-of', why: 'family member' },
    { source: 'docs-page', target: 'agent-loop', kind: 'explains', why: 'page explains loop' },
  ],
  tour: {
    chapters: [
      { id: 'basics', title: 'Basics' },
      { id: 'layers', title: 'Layers' },
      { id: 'extras', title: 'Extras' },
    ],
    steps: [
      { node: 'agent-loop', chapter: 'basics', title: 'The loop', text: 'Loop text.' },
      { node: 'core', chapter: 'basics', title: 'The core', text: 'Core text.' },
      { node: 'contracts', chapter: 'layers', title: 'Contracts', text: 'Contracts text.' },
      { node: 'cli', chapter: 'extras', title: 'The CLI', text: 'CLI text.' },
    ],
  },
  bounds: { x: [0, 1], y: [0, 1], z: [0, 1] },
};

const html = renderToStaticMarkup(createElement(GuideIndex, { graph, LinkComponent: A }));

function article(id: string): string {
  const m = html.match(new RegExp(`<article id="${id}"[^>]*>([\\s\\S]*?)</article>`));
  if (!m) throw new Error(`no article ${id}`);
  return m[1] ?? '';
}

describe('GuideIndex SSR (SH-1, SH-5, TR-7, PF-11)', () => {
  it('renders one h1 and no script', () => {
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
    expect(html).not.toContain('<script');
  });

  it('renders the tour with chapter h3s and #tour-<n> items', () => {
    expect(html).toContain('id="tour"');
    for (const c of graph.tour.chapters)
      expect(html).toMatch(new RegExp(`<h3[^>]*>${c.title}</h3>`));
    for (let n = 1; n <= graph.tour.steps.length; n++) expect(html).toContain(`<li id="tour-${n}"`);
    expect(html).not.toContain('id="tour-5"');
    const step1 = html.match(/<li id="tour-1"[^>]*>([\s\S]*?)<\/li>/)?.[1] ?? '';
    expect(step1).toContain('The loop');
    expect(step1).toContain('Loop text.');
    expect(step1).toContain('href="#agent-loop"');
  });

  it('numbers steps continuously across chapters', () => {
    expect(html).toMatch(/<ol[^>]*start="3"/);
  });

  it('renders id="index" with one article per node', () => {
    expect(html).toContain('id="index"');
    expect(html.match(/<article id="/g)).toHaveLength(nodes.length);
    for (const n of nodes) expect(html).toContain(`<article id="${n.id}"`);
  });

  it('groups nodes by kind in the fixed order', () => {
    const order = [
      'concept',
      'personality',
      'layer',
      'package',
      'app',
      'extension-family',
      'extension',
      'tool',
      'doc',
    ] as const;
    expect([...order].sort()).toEqual([...NODE_KINDS].sort());
    const at = order.map((k) => html.indexOf(`<h3 id="kind-${k}"`));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html).toContain(`>${KIND_STYLE['extension-family'].label}`);
  });

  it('keeps headings in order (no level skipped)', () => {
    const levels = [...html.matchAll(/<h([1-6])[ >]/g)].map((m) => Number(m[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i++) {
      expect((levels[i] ?? 0) - (levels[i - 1] ?? 0)).toBeLessThanOrEqual(1);
    }
  });

  it('renders every panel field for a full node (F4-F14)', () => {
    const a = article('agent-loop');
    expect(a).toContain('Title agent-loop');
    expect(a).toContain('The turn engine');
    expect(a).toContain('Concept');
    expect(a).toContain('Summary of agent-loop.');
    expect(a).toContain('First paragraph.');
    expect(a).toContain('Second');
    expect(a).toMatch(/<dl[\s\S]*<dt>Rows<\/dt>\s*<dd>3<\/dd>/);
    expect(a).toMatch(/<pre[^>]*><code[^>]*>for await/);
    expect(a).toContain('href="/docs/loop"');
    expect(a).toMatch(/Read the docs:\s*<a href="\/docs\/agent-loop">Docs for agent-loop<\/a>/);
    expect(a).toContain('href="/docs/agent-loop"');
    expect(a).toContain('href="/docs/extra"');
    expect(a).toContain('Edit on GitHub');
    expect(a).toContain(
      'href="https://github.com/ethosagent/ethos/blob/main/docs/guide/nodes/agent-loop.md"',
    );
    expect(a).toContain('rel="noopener"');
  });

  it('S4: renders MarkdownLite, so **bold** is <strong> and the section is retitled', () => {
    const a = article('agent-loop');
    expect(a).toContain('<strong>paragraph</strong>');
    expect(a).not.toContain('**');
    expect(html).toContain('Every node, in text');
    expect(html).not.toContain('All nodes');
  });

  it('omits optional fields when absent and shows the docs empty state (CP-23)', () => {
    const a = article('read-file');
    expect(a).not.toContain('<dl');
    expect(a).not.toContain('<pre');
    expect(a).toContain('No docs page for this yet. The source is the reference.');
  });

  it('groups neighbours by direction-aware label with #id links (CP-4)', () => {
    const a = article('core');
    expect(a).toContain(EDGE_LABELS.implements.incoming);
    expect(a).toContain(EDGE_LABELS['depends-on'].outgoing);
    expect(a).toContain(EDGE_LABELS['depends-on'].incoming);
    expect(a).toContain('href="#agent-loop"');
    expect(a).toContain('href="#contracts"');
    expect(a).toContain('href="#cli"');
    expect(a).toContain('core owns the loop');
    // Fixed order: Implemented by, Depends on, Used by.
    const i1 = a.indexOf('Implemented by');
    const i2 = a.indexOf('Depends on');
    const i3 = a.indexOf('Used by');
    expect(i1).toBeLessThan(i2);
    expect(i2).toBeLessThan(i3);
  });

  it('merges both directions of a relates edge into one Related group', () => {
    const a = article('agent-loop');
    expect(a.match(/Related/g)).toHaveLength(1);
    expect(a).toContain('href="#researcher"');
    expect(a).toContain('href="#read-file"');
  });

  it('shows the doc kind for doc nodes', () => {
    expect(article('docs-page')).toContain('reference');
  });

  it('never imports zod or the schema at runtime (zod leak guard)', () => {
    const src = readFileSync(join(here, '../../components/Guide/GuideIndex.tsx'), 'utf8');
    expect(src).not.toMatch(/from 'zod'/);
    const runtime = [...src.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gm)].map(
      (m) => m[1],
    );
    expect(runtime.filter((p) => /schema$/.test(p ?? ''))).toEqual([]);
  });
});
