import { describe, expect, it } from 'vitest';
import { KIND_STYLE, NODE_KINDS, ROOT_TOKEN, SECTION_TOKEN } from '../kinds';
import {
  connections,
  edgePanelHeading,
  panelModel,
  panelNeighbours,
  tooltipText,
} from '../panel-model';
import { badgeLabel, nodeToken } from '../sections';
import { type GuideAction, type GuideState, guideReducer, initialState } from '../state';
import { GRAPH, NODES } from './graph-fixture';

function run(...actions: GuideAction[]): GuideState {
  return actions.reduce((s, a) => guideReducer(GRAPH, s, a), initialState());
}
function nodePanel(id: string, ...more: GuideAction[]) {
  const model = panelModel(GRAPH, run({ type: 'open', id }, ...more));
  if (model?.mode !== 'node') throw new Error(`no node panel for ${id}`);
  return model;
}

describe('panelModel: nothing open', () => {
  it('is null with no selection', () => {
    expect(panelModel(GRAPH, initialState())).toBeNull();
  });
});

describe('panelModel: every kind (CP-1, CP-2, CP-3, CP-5, CP-17, CP-18)', () => {
  for (const kind of NODE_KINDS) {
    it(`${kind}: badge, title, lead, read more and source follow the node`, () => {
      const node = NODES.find((n) => n.kind === kind);
      if (!node) throw new Error(`fixture has no ${kind}`);
      const m = nodePanel(node.id);
      expect(m.kind).toEqual({
        kind,
        label: badgeLabel(node, GRAPH),
        shape: KIND_STYLE[kind].shape,
        token: nodeToken(node),
      });
      expect(m.title).toBe(node.title);
      expect(m.lead).toBe(node.lead);
      expect(m.summary).toBe(node.summary ?? null);
      expect(m.where).toEqual(node.where);
      expect(m.readMore).toEqual([...(node.docs ? [node.docs] : []), ...node.links]);
      expect(m.shareId).toBe(node.id);
      expect(m.source).toEqual(
        node.source ? { label: node.source.label, href: node.source.href } : null,
      );
    });
  }

  it('badges: a concept names its numbered section, a hub its number, the root the map', () => {
    expect(nodePanel('agent-loop').kind.label).toBe('03 · Agent loop');
    expect(nodePanel('section-models').kind.label).toBe('Section 04');
    expect(nodePanel('overview').kind.label).toBe('The map');
  });

  it('the badge wears the section token; the root the neutral one (CP-2, plan D8)', () => {
    expect(nodePanel('tools').kind.token).toBe(SECTION_TOKEN.models);
    expect(nodePanel('section-loop').kind.token).toBe(SECTION_TOKEN.loop);
    expect(nodePanel('overview').kind.token).toBe(ROOT_TOKEN);
  });

  it('a concept links back to its section hub; a hub and the root do not', () => {
    expect(nodePanel('memory').section).toEqual({
      id: 'section-loop',
      title: 'Agent loop',
      lead: 'The engine that runs one turn.',
      token: SECTION_TOKEN.loop,
    });
    expect(nodePanel('section-loop').section).toBeNull();
    expect(nodePanel('overview').section).toBeNull();
  });

  it('a hub lists its members in order with their leads', () => {
    expect(nodePanel('section-loop').members.map((m) => [m.id, m.lead])).toEqual([
      ['agent-loop', 'The engine behind every reply.'],
      ['memory', 'Memory in plain words.'],
    ]);
    expect(nodePanel('overview').members.map((m) => m.id)).toEqual([
      'section-loop',
      'section-models',
    ]);
    expect(nodePanel('tools').members).toEqual([]);
  });

  it('a section hub lists its connected sections with the concept links behind them', () => {
    expect(nodePanel('section-loop').connections).toEqual([
      {
        section: {
          id: 'section-models',
          title: 'Models & tools',
          lead: 'Where the thinking and the doing come from.',
          token: SECTION_TOKEN.models,
        },
        links: [
          {
            from: { id: 'agent-loop', title: 'Agent loop' },
            to: { id: 'tools', title: 'Tools' },
            why: 'the loop runs tools',
          },
        ],
      },
    ]);
    expect(connections(GRAPH, 'section-models')[0]?.links[0]?.from.id).toBe('tools');
    expect(nodePanel('agent-loop').connections).toEqual([]);
  });

  it('glossary terms resolve their node; a term with no node has see: null', () => {
    expect(nodePanel('memory').terms).toEqual([
      {
        term: 'Turn',
        text: 'One message in, one `reply` out.',
        see: { id: 'agent-loop', title: 'Agent loop' },
      },
      { term: 'Scope', text: 'Which memory a turn reads.', see: null },
    ]);
  });

  it('F12 neighbours are the relates links only (membership has its own blocks)', () => {
    expect(nodePanel('agent-loop').neighbours.map((g) => g.label)).toEqual(['Related']);
    expect(nodePanel('section-loop').neighbours).toEqual([]);
    expect(panelNeighbours(GRAPH, 'tools').map((g) => g.count)).toEqual([1]);
  });

  it('F11 snippet passes through', () => {
    expect(nodePanel('agent-loop').snippet?.lang).toBe('ts');
    expect(nodePanel('tools').snippet).toBeNull();
  });
});

describe('F9 body collapse (CP-11)', () => {
  const long = (n: number) => Array.from({ length: n }, () => 'word').join(' ');

  function withBody(body: string) {
    const nodes = GRAPH.nodes.map((n) => (n.id === 'agent-loop' ? { ...n, body } : n));
    const g = { ...GRAPH, nodes };
    const model = panelModel(
      g,
      guideReducer(g, initialState(), { type: 'open', id: 'agent-loop' }),
    );
    if (model?.mode !== 'node') throw new Error('panel');
    return model;
  }

  it('shows a short body whole', () => {
    const m = withBody('Short.\n\nTwo paragraphs.');
    expect(m.body).toEqual({
      full: 'Short.\n\nTwo paragraphs.',
      preview: 'Short.',
      collapsible: false,
    });
  });

  it('collapses a body over 600 chars to its first paragraph', () => {
    const body = `${long(40)}\n\n${long(100)}`;
    expect(body.length).toBeGreaterThan(600);
    const m = withBody(body);
    expect(m.body?.collapsible).toBe(true);
    expect(m.body?.preview).toBe(long(40));
    expect(m.body?.full).toBe(body);
  });

  it('does not collapse at exactly 600 chars', () => {
    const body = `${'a'.repeat(300)}\n\n${'b'.repeat(298)}`;
    expect(body).toHaveLength(600);
    expect(withBody(body).body?.collapsible).toBe(false);
  });

  it('does not offer Show more when one long paragraph is all there is', () => {
    expect(withBody('x'.repeat(700)).body?.collapsible).toBe(false);
  });

  it('has no body block for an empty body', () => {
    expect(withBody('').body).toBeNull();
  });
});

describe('F2 breadcrumbs and F6/F7 tour (CP-13, CP-14)', () => {
  it('hides breadcrumbs until there is somewhere to go back to', () => {
    expect(nodePanel('agent-loop').breadcrumbs).toEqual([]);
    expect(nodePanel('agent-loop').canGoBack).toBe(false);
  });

  it('lists the last 3 opened nodes, current last', () => {
    const m = nodePanel(
      'agent-loop',
      { type: 'open', id: 'tools' },
      { type: 'open', id: 'memory' },
    );
    expect(m.breadcrumbs).toEqual([
      { id: 'agent-loop', title: 'Agent loop', current: false },
      { id: 'tools', title: 'Tools', current: false },
      { id: 'memory', title: 'Memory', current: true },
    ]);
    expect(m.canGoBack).toBe(true);
  });

  it('F6: a tour stop shows "Tour stop N of M" for its first stop, with a start-here button', () => {
    const m = nodePanel('agent-loop');
    expect(m.tourStop).toEqual({
      step: 0,
      label: 'Tour stop 1 of 4 · Chapter 1',
      startHere: true,
    });
    expect(nodePanel('tools').tourStop?.label).toBe('Tour stop 3 of 4 · Chapter 2');
  });

  it('F6 is absent for a node that is not a stop', () => {
    expect(nodePanel('memory').tourStop).toBeNull();
  });

  it('F7: during a tour the step title and text appear, and start-here is off', () => {
    const m = nodePanel('section-loop', { type: 'tourStart', at: 1 });
    expect(m.tourText).toEqual({ title: 'A section', text: 'six seven eight' });
    expect(m.tourStop?.startHere).toBe(false);
  });

  it('F7 is absent when the user opened a different node mid-tour', () => {
    const m = nodePanel('memory', { type: 'tourStart', at: 0 }, { type: 'open', id: 'tools' });
    expect(m.id).toBe('tools');
    expect(m.tourText).toBeNull();
  });

  it('F7 is absent outside a tour', () => {
    expect(nodePanel('section-loop').tourText).toBeNull();
  });
});

describe('edge mode (CP-20)', () => {
  const edge = { source: 'section-loop', target: 'section-models', kind: 'connects' as const };

  it('shows both endpoints, the label and the why', () => {
    const m = panelModel(GRAPH, run({ type: 'openEdge', edge }));
    expect(m).toEqual({
      mode: 'edge',
      heading: 'Agent loop → Models & tools',
      source: { id: 'section-loop', title: 'Agent loop' },
      target: { id: 'section-models', title: 'Models & tools' },
      label: 'Connected sections',
      why: '1 concept link: Agent loop ↔ Tools',
      shareId: 'section-loop',
    });
  });

  it('edgePanelHeading joins titles with an arrow', () => {
    expect(edgePanelHeading('A', 'B')).toBe('A → B');
  });
});

describe('tooltipText (CP-22, MB-2)', () => {
  it('is a subset of the panel fields, so touch users lose nothing', () => {
    for (const node of NODES) {
      const m = nodePanel(node.id);
      const tip = tooltipText(node, GRAPH);
      expect(tip.title).toBe(m.title);
      expect(tip.kind).toBe(m.kind.label);
      expect(tip.summary).toBe(m.lead);
      expect(Object.keys(tip).sort()).toEqual(['kind', 'summary', 'title']);
    }
  });
});
