import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import DetailPanel, { placementFor } from '../../components/Guide/DetailPanel';
import { KIND_STYLE, NODE_KINDS } from '../kinds';
import { DOCS_EMPTY_TEXT, panelModel } from '../panel-model';
import type { GraphNode } from '../schema';
import { nodeToken } from '../theme';
import { GRAPH, hubGraph } from './graph-fixture';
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
  it('F3 kind badge in the legend token, F4 title heading focusable, F5 subtitle', () => {
    expect(out).toContain(`var(${KIND_STYLE.concept.token})`);
    expect(out).toContain('>Concept<');
    expect(out).toMatch(/<h2[^>]*tabindex="-1"[^>]*>Agent loop<\/h2>/);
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
  it('F12 neighbours: groups with counts, rows are buttons that show the edge why', () => {
    expect(out).toContain('Implemented by');
    expect(out).toContain('Related');
    expect(out).toMatch(/<button[^>]*>[\s\S]*?Core package[\s\S]*?<\/button>/);
    expect(out).toContain('owns the loop');
    expect(out).toContain('the loop runs tools');
  });
  it('F13 docs link and extra links, F14 source link, F15 copy link', () => {
    expect(out).toContain('Read the docs');
    expect(out).toContain('href="/docs/getting-started/architecture"');
    expect(out).toContain('href="/docs/building/hooks"');
    expect(out).toContain(
      'href="https://github.com/ethosagent/ethos/blob/main/docs/guide/nodes/agent-loop.md"',
    );
    expect(out).toContain('rel="noopener"');
    expect(out).toContain('Copy link');
  });
  it('F2 breadcrumbs and Back appear once there is a trail', () => {
    expect(out).not.toContain('Back</button>');
    const model = panelModel(
      GRAPH,
      stateAfter({ type: 'open', id: 'agent-loop' }, { type: 'open', id: 'toolset' }),
    );
    if (!model) throw new Error('no model');
    const trail = html(createElement(DetailPanel, props(model)));
    expect(trail).toContain('Agent loop');
    expect(trail).toContain('aria-label="Breadcrumbs"');
    expect(trail).toContain('>Back<');
  });
});

describe('DetailPanel per kind (matrix)', () => {
  it('every kind renders its badge token, its title and its summary', () => {
    for (const kind of NODE_KINDS) {
      const node = GRAPH.nodes.find((n) => n.kind === kind);
      if (!node) throw new Error(`fixture has no ${kind}`);
      const out = render(node.id);
      expect(out, kind).toContain(`var(${nodeToken(node)})`);
      expect(out, kind).toContain(node.title);
      expect(out, kind).toContain(node.summary);
      expect(out, kind).toContain('data-placement="drawer"');
    }
  });

  it('F10 metadata is a dl of the rows the kind has', () => {
    const pkg = render('pkg-core');
    expect(pkg).toContain('<dl');
    for (const label of ['Version', 'Layer', 'Dir']) expect(pkg).toContain(`>${label}<`);
    expect(pkg).toContain('0.9.0');
    expect(render('layer-core')).toContain('May import');
    expect(render('researcher')).toContain('claude-opus-4');
    expect(render('doc-quickstart')).toContain('tutorial');
  });

  it('the personality badge uses its accent token', () => {
    expect(render('researcher')).toContain('var(--ethos-accent-researcher)');
  });

  it('F13 empty state when docs is null (CP-23)', () => {
    const out = render('pkg-core');
    expect(out).toContain(DOCS_EMPTY_TEXT);
    expect(out).not.toContain('Read the docs');
  });

  it('F14 source label follows the node: Edit for authored, source otherwise', () => {
    expect(render('doc-quickstart')).toContain('>Edit<');
    expect(render('pkg-core')).toContain('>Source<');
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
    const long: GraphNode = {
      ...(GRAPH.nodes[0] as GraphNode),
      body: `First paragraph.\n\n${'Tail sentence. '.repeat(60)}`,
    };
    const graph = { ...GRAPH, nodes: [long, ...GRAPH.nodes.slice(1)] };
    const model = panelModel(graph, stateAfter({ type: 'open', id: 'agent-loop' }));
    if (!model) throw new Error('no model');
    const out = html(createElement(DetailPanel, props(model, { graph })));
    expect(out).toContain('First paragraph.');
    expect(out).not.toContain('Tail sentence.');
    expect(out).toContain('Show more');
  });

  it('F12 caps a group at 12 rows with a Show all N button', () => {
    const graph = hubGraph(14);
    const model = panelModel(graph, {
      ...stateAfter(),
      selected: 'hub',
    });
    if (!model) throw new Error('no model');
    const out = html(createElement(DetailPanel, props(model, { graph })));
    expect(out).toContain('Used by');
    expect(out).toContain('>14<');
    expect(out).toContain('Show all 14');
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
        edge: { source: 'app-ethos', target: 'pkg-core', kind: 'depends-on' },
      }),
    );
    if (!model) throw new Error('no model');
    const out = html(createElement(DetailPanel, props(model)));
    expect(out).toContain('Ethos CLI → Core package');
    expect(out).toContain('Depends on');
    expect(out).toContain('workspace dependency');
    expect(out).toContain('aria-label="Close panel"');
    expect(out).toContain('Copy link');
    expect(out).toMatch(/<button[^>]*>Ethos CLI<\/button>/);
    expect(out).toMatch(/<button[^>]*>Core package<\/button>/);
  });
});
