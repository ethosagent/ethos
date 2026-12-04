import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import DetailPanel, { placementFor } from '../../components/Guide/DetailPanel';
import { NODE_KINDS, SECTION_TOKEN } from '../kinds';
import { panelModel } from '../panel-model';
import type { Graph, GraphNode } from '../schema';
import { nodeToken } from '../sections';
import { GRAPH } from './graph-fixture';
import { A, html, noop, stateAfter } from './ui-helpers';

// CP-1..CP-14, CP-17, CP-18, CP-20, CP-23, SH-3: DetailPanel renders every field its
// PanelModel carries (F1-F15). panel-model.test pins what is in the model; this pins that
// it reaches the markup.

const SITE = 'https://ethosagent.ai';

function props(
  model: NonNullable<ReturnType<typeof panelModel>>,
  over: Partial<Parameters<typeof DetailPanel>[0]> = {},
): Parameters<typeof DetailPanel>[0] {
  return {
    model,
    graph: GRAPH,
    placement: 'drawer',
    siteUrl: SITE,
    LinkComponent: A,
    onClose: noop,
    onOpen: noop,
    onBack: noop,
    onStartTour: noop,
    onHover: noop,
    copy: async () => true,
    announce: noop,
    ...over,
  };
}

function render(id: string, over: Partial<Parameters<typeof DetailPanel>[0]> = {}): string {
  const model = panelModel(GRAPH, stateAfter({ type: 'open', id }));
  if (!model) throw new Error(`no model for ${id}`);
  return html(createElement(DetailPanel, props(model, over)));
}

describe('DetailPanel: every field for the concept node (F1-F15)', () => {
  const out = render('agent-loop');

  it('F1 close button with its label', () => {
    expect(out).toContain('aria-label="Close panel"');
  });
  it('F3 section badge in the section token opens the hub, F4 title heading focusable', () => {
    expect(out).toContain(`var(${SECTION_TOKEN.loop})`);
    expect(out).toMatch(/<button[^>]*>03 · Agent loop<\/button>/);
    expect(out).toMatch(/<h2[^>]*tabindex="-1"[^>]*>Agent loop<\/h2>/);
  });
  it('F5 lead comes first, before the tour stop and the summary', () => {
    expect(out).toContain('data-field="lead"');
    expect(out.indexOf('The engine behind every reply.')).toBeLessThan(
      out.indexOf('One turn: prompt, model, tools, result.'),
    );
  });
  it('F6 tour stop with a start-here button', () => {
    expect(out).toContain('Tour stop 1 of 4');
    expect(out).toContain('Start tour here');
  });
  it('F8 summary, F9 body', () => {
    expect(out).toContain('One turn: prompt, model, tools, result.');
    expect(out).toContain('The loop drains to exhaustion.');
  });
  it('F11 snippet with Copy and a From link', () => {
    expect(out).toContain('for await (const e of loop.run(m)) {}');
    expect(out).toContain('>Copy<');
    expect(out).toContain('href="/docs/building/loop"');
  });
  it('F12 neighbours: relates rows are buttons that show the edge why', () => {
    expect(out).toContain('Related');
    expect(out).toMatch(/<button[^>]*>[\s\S]*?Tools[\s\S]*?<\/button>/);
    expect(out).toContain('the loop runs tools');
    expect(out).not.toContain('>Part of');
  });
  it('F13 where it lives and read more, F14 source link, F15 copy link', () => {
    expect(out).toContain('Where it lives');
    expect(out).toContain(
      'href="https://github.com/ethosagent/ethos/blob/main/packages/core/src/agent-loop.ts"',
    );
    expect(out).toContain('<code>AgentLoop</code>');
    expect(out).toContain('Read more');
    expect(out).toContain('href="/docs/getting-started/architecture"');
    expect(out).toContain('href="/docs/building/hooks"');
    expect(out).toContain(
      'href="https://github.com/ethosagent/ethos/blob/main/docs/guide/nodes/agent-loop.md"',
    );
    expect(out).not.toContain('rel=');
    expect(out).toContain('Copy link');
  });
  it('F2 breadcrumbs and Back appear once there is a trail', () => {
    expect(out).not.toContain('Back</button>');
    const model = panelModel(
      GRAPH,
      stateAfter({ type: 'open', id: 'agent-loop' }, { type: 'open', id: 'tools' }),
    );
    if (!model) throw new Error('no model');
    const trail = html(createElement(DetailPanel, props(model)));
    expect(trail).toContain('Agent loop');
    expect(trail).toContain('aria-label="Breadcrumbs"');
    expect(trail).toContain('>Back<');
  });
});

describe('DetailPanel per kind', () => {
  it('every kind renders its badge token, its title and its lead', () => {
    for (const kind of NODE_KINDS) {
      const node = GRAPH.nodes.find((n) => n.kind === kind);
      if (!node) throw new Error(`fixture has no ${kind}`);
      const out = render(node.id);
      expect(out, kind).toContain(`var(${nodeToken(node)})`);
      expect(out, kind).toContain(node.title.replace('&', '&amp;'));
      expect(out, kind).toContain(node.lead);
      expect(out, kind).toContain('data-placement="drawer"');
    }
  });

  it('a section hub lists its members with leads and its connected sections with reasons', () => {
    const out = render('section-loop');
    expect(out).toContain('>Section 03<');
    expect(out).toContain('In this section');
    expect(out).toContain('The engine behind every reply.');
    expect(out).toContain('Connected sections');
    expect(out).toContain('Models &amp; tools');
    expect(out).toContain('Agent loop ↔ Tools: the loop runs tools');
  });

  it('the root lists the sections', () => {
    const out = render('overview');
    expect(out).toContain('>The map<');
    expect(out).toMatch(/Sections[\s\S]*Agent loop[\s\S]*Models &amp; tools/);
  });

  it('the glossary renders a dl, a linked term as a button, a plain term as text', () => {
    const out = render('memory');
    expect(out).toContain('data-field="terms"');
    expect(out).toMatch(/<dt><button[^>]*>Turn<\/button><\/dt>/);
    expect(out).toContain('<dt>Scope</dt>');
    expect(out).toContain('<code>reply</code>');
  });

  it('hides Read more and Where it lives when a node has neither', () => {
    const out = render('section-models');
    expect(out).not.toContain('Read more');
    expect(out).not.toContain('Where it lives');
  });
});

describe('DetailPanel behaviour', () => {
  it('F7 shows the running tour text above the summary', () => {
    const model = panelModel(GRAPH, stateAfter({ type: 'tourStart', at: 0 }));
    if (!model) throw new Error('no model');
    const out = html(createElement(DetailPanel, props(model)));
    expect(out).toContain('one two three four five');
    expect(out).not.toContain('Start tour here');
    expect(out.indexOf('one two three four five')).toBeLessThan(
      out.indexOf('One turn: prompt, model, tools, result.'),
    );
  });

  it('F9 collapses a body over 600 chars behind Show more', () => {
    const body = `First paragraph.\n\n${'Tail sentence. '.repeat(60)}`;
    const nodes: GraphNode[] = GRAPH.nodes.map((n) => (n.id === 'agent-loop' ? { ...n, body } : n));
    const graph = { ...GRAPH, nodes };
    const model = panelModel(graph, stateAfter({ type: 'open', id: 'agent-loop' }));
    if (!model) throw new Error('no model');
    const out = html(createElement(DetailPanel, props(model, { graph })));
    expect(out).toContain('First paragraph.');
    expect(out).not.toContain('Tail sentence.');
    expect(out).toContain('Show more');
  });

  it('F12 caps a group at 12 rows with a Show all N button', () => {
    const tools = GRAPH.nodes.find((n) => n.id === 'tools');
    if (!tools) throw new Error('fixture');
    const spokes = Array.from({ length: 14 }, (_, i) => ({
      ...tools,
      id: `spoke-${String(i).padStart(2, '0')}`,
      title: `Spoke ${i}`,
    }));
    const graph: Graph = {
      ...GRAPH,
      nodes: [...GRAPH.nodes, ...spokes],
      edges: [
        ...GRAPH.edges,
        ...spokes.map((sp) => ({
          source: 'agent-loop',
          target: sp.id,
          kind: 'relates' as const,
          why: 'x',
        })),
      ],
    };
    const model = panelModel(graph, { ...stateAfter(), selected: 'agent-loop' });
    if (!model) throw new Error('no model');
    const out = html(createElement(DetailPanel, props(model, { graph })));
    expect(out).toContain('Related');
    expect(out).toContain('>16<');
    expect(out).toContain('Show all 16');
    expect(out).not.toContain('Spoke 9');
  });

  it('CP-10 placement: drawer from 1024px, sheet below', () => {
    expect(placementFor(false)).toBe('drawer');
    expect(placementFor(true)).toBe('sheet');
    expect(render('agent-loop', { placement: 'sheet' })).toContain('data-placement="sheet"');
  });

  it('CP-20 edge mode: both endpoints, the label, the why, Close and Copy link', () => {
    const model = panelModel(
      GRAPH,
      stateAfter({
        type: 'openEdge',
        edge: { source: 'agent-loop', target: 'tools', kind: 'relates' },
      }),
    );
    if (!model) throw new Error('no model');
    const out = html(createElement(DetailPanel, props(model)));
    expect(out).toContain('Agent loop → Tools');
    expect(out).toContain('Related');
    expect(out).toContain('the loop runs tools');
    expect(out).toContain('aria-label="Close panel"');
    expect(out).toContain('Copy link');
    expect(out).toMatch(/<button[^>]*>Agent loop<\/button>/);
    expect(out).toMatch(/<button[^>]*>Tools<\/button>/);
  });
});
