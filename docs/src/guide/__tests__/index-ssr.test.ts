import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import GuideIndex from '../../components/Guide/GuideIndex';
import { SECTION_TOKEN } from '../kinds';
import { GRAPH as graph } from './graph-fixture';

const here = dirname(fileURLToPath(import.meta.url));

function A(props: { to: string; children?: ReactNode }) {
  return createElement('a', { href: props.to }, props.children);
}

const html = renderToStaticMarkup(createElement(GuideIndex, { graph, LinkComponent: A }));
const nodes = graph.nodes;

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
    expect(step1).toContain('one two three four five');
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

  it('orders the root, then each section hub followed by its members', () => {
    const order = ['overview', 'section-loop', 'agent-loop', 'memory', 'section-models', 'tools'];
    const at = order.map((id) => html.indexOf(`<article id="${id}"`));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
  });

  it('colours each section: the hub heading and every article rule use the section token', () => {
    expect(article('section-loop')).toMatch(
      new RegExp(`<h3[^>]*style="color:var\\(${SECTION_TOKEN.loop}\\)"[^>]*>03 Agent loop</h3>`),
    );
    expect(html).toMatch(
      /<article id="memory"[^>]*border-left-color:var\(--ethos-guide-section-loop\)/,
    );
  });

  it('keeps headings in order (no level skipped)', () => {
    const levels = [...html.matchAll(/<h([1-6])[ >]/g)].map((m) => Number(m[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i++) {
      expect((levels[i] ?? 0) - (levels[i - 1] ?? 0)).toBeLessThanOrEqual(1);
    }
  });

  it('renders every panel field for a full concept (F3-F14)', () => {
    const a = article('agent-loop');
    expect(a).toContain('Agent loop');
    expect(a).toContain('03 · Agent loop');
    expect(a).toContain('The engine behind every reply.');
    expect(a).toContain('One turn: prompt, model, tools, result.');
    expect(a).toContain('The loop drains to exhaustion.');
    expect(a).toMatch(/<pre[^>]*><code[^>]*>for await/);
    expect(a).toContain('href="/docs/building/loop"');
    expect(a).toContain('Where it lives');
    expect(a).toContain(
      'href="https://github.com/ethosagent/ethos/blob/main/packages/core/src/agent-loop.ts"',
    );
    expect(a).toContain('Read more');
    expect(a).toContain('href="/docs/getting-started/architecture"');
    expect(a).toContain('href="/docs/building/hooks"');
    expect(a).toContain('Edit on GitHub');
    expect(a).not.toContain('rel=');
  });

  it('S4: renders MarkdownLite and the retitled index heading', () => {
    expect(article('memory')).toContain('<code>reply</code>');
    expect(html).toContain('Every section, in text');
  });

  it('a section hub lists its members with leads and its connected sections with reasons', () => {
    const a = article('section-loop');
    expect(a).toContain('In this section');
    expect(a).toContain('href="#agent-loop"');
    expect(a).toContain('The engine behind every reply.');
    expect(a).toContain('Connected sections');
    expect(a).toContain('href="#section-models"');
    expect(a).toContain('Agent loop ↔ Tools: the loop runs tools');
  });

  it('the glossary renders its terms, linking those with a node', () => {
    const a = article('memory');
    expect(a).toMatch(/<dt><a href="#agent-loop">Turn<\/a><\/dt>/);
    expect(a).toContain('<dt>Scope</dt>');
  });

  it('omits optional blocks when absent', () => {
    const a = article('section-models');
    expect(a).not.toContain('<pre');
    expect(a).not.toContain('Read more');
    expect(a).not.toContain('Where it lives');
  });

  it('lists only relates neighbours, merged into one Related group with #id links (CP-4)', () => {
    const a = article('agent-loop');
    expect(a.match(/Related/g)).toHaveLength(1);
    expect(a).toContain('href="#memory"');
    expect(a).toContain('href="#tools"');
    expect(a).not.toContain('Part of');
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
