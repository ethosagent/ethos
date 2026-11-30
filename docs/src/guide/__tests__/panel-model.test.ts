import { describe, expect, it } from 'vitest';
import { KIND_STYLE, NODE_KINDS } from '../kinds';
import { edgePanelHeading, panelModel, tooltipText } from '../panel-model';
import { type GuideAction, type GuideState, guideReducer, initialState } from '../state';
import { nodeToken } from '../theme';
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
    it(`${kind}: F3, F4, F5, F8, F10, F13, F14 follow the per-kind matrix`, () => {
      const node = NODES.find((n) => n.kind === kind);
      if (!node) throw new Error(`fixture has no ${kind}`);
      const m = nodePanel(node.id);

      expect(m.kind).toEqual({
        kind,
        label: KIND_STYLE[kind].label,
        shape: KIND_STYLE[kind].shape,
        token: nodeToken(node),
      });
      expect(m.title).toBe(node.title);
      expect(m.subtitle).toBe(node.subtitle);
      expect(m.summary).toBe(node.summary);
      expect(m.meta).toEqual(node.meta);
      expect(m.links).toEqual(node.links);
      expect(m.shareId).toBe(node.id);

      if (node.docs) {
        expect(m.docs).toEqual(node.docs);
        expect(m.docsEmpty).toBeNull();
      } else {
        expect(m.docs).toBeNull();
        expect(m.docsEmpty).toBe('No docs page for this yet. The source is the reference.');
      }

      if (node.source) {
        // build.ts owns the label (S3); the panel passes it through.
        expect(m.source).toEqual({ label: node.source.label, href: node.source.href });
      } else {
        expect(m.source).toBeNull();
      }
    });
  }

  it('shows the matrix fields per kind (subtitle, meta labels, snippet, docs)', () => {
    expect(nodePanel('researcher').subtitle).toBe('claude-opus-4');
    expect(nodePanel('researcher').meta.map((r) => r.label)).toEqual(['Model', 'Tools']);
    expect(nodePanel('layer-core').meta.map((r) => r.label)).toEqual(['May import']);
    expect(nodePanel('pkg-core').meta.map((r) => r.label)).toEqual(['Version', 'Layer', 'Dir']);
    expect(nodePanel('fam-tools').meta.map((r) => r.label)).toEqual(['Members']);
    expect(nodePanel('tool-bash').meta.map((r) => r.label)).toEqual(['Used by']);
    expect(nodePanel('doc-quickstart').meta.map((r) => r.label)).toEqual(['Kind', 'Section']);
    expect(nodePanel('agent-loop').snippet?.lang).toBe('ts');
    expect(nodePanel('tool-bash').snippet?.lang).toBe('bash');
    expect(nodePanel('pkg-core').snippet).toBeNull();
    expect(nodePanel('layer-core').docs?.label).toBe('The layer law');
  });

  it('omits the subtitle when the node has none (F5)', () => {
    expect(nodePanel('agent-loop').subtitle).toBeUndefined();
  });

  it('a personality badge takes its accent token, others the KIND_STYLE token (CP-2)', () => {
    expect(nodePanel('researcher').kind.token).toBe('--ethos-accent-researcher');
    expect(nodePanel('tool-bash').kind.token).toBe(KIND_STYLE.tool.token);
  });

  it('F12 neighbours come from groupNeighbours', () => {
    expect(nodePanel('pkg-core').neighbours.map((g) => g.label)).toEqual([
      'Implements',
      'Used by',
      'In layer',
    ]);
  });

  it('F15 copy link carries the id', () => {
    expect(nodePanel('toolset').shareId).toBe('toolset');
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
      { type: 'open', id: 'toolset' },
      { type: 'open', id: 'researcher' },
    );
    expect(m.breadcrumbs).toEqual([
      { id: 'agent-loop', title: 'Agent loop', current: false },
      { id: 'toolset', title: 'Toolset', current: false },
      { id: 'researcher', title: 'Researcher', current: true },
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
    expect(nodePanel('tool-bash').tourStop?.label).toBe('Tour stop 3 of 4 · Chapter 2');
  });

  it('F6 is absent for a node that is not a stop', () => {
    expect(nodePanel('pkg-core').tourStop).toBeNull();
  });

  it('F7: during a tour the step title and text appear, and start-here is off', () => {
    const m = nodePanel('researcher', { type: 'tourStart', at: 1 });
    expect(m.tourText).toEqual({ title: 'A personality', text: 'six seven eight' });
    expect(m.tourStop?.startHere).toBe(false);
  });

  it('F7 is absent when the user opened a different node mid-tour', () => {
    const m = nodePanel(
      'researcher',
      { type: 'tourStart', at: 0 },
      { type: 'open', id: 'toolset' },
    );
    expect(m.id).toBe('toolset');
    expect(m.tourText).toBeNull();
  });

  it('F7 is absent outside a tour', () => {
    expect(nodePanel('researcher').tourText).toBeNull();
  });
});

describe('edge mode (CP-20)', () => {
  const edge = { source: 'app-ethos', target: 'pkg-core', kind: 'depends-on' as const };

  it('shows both endpoints, the label and the why', () => {
    const m = panelModel(GRAPH, run({ type: 'openEdge', edge }));
    expect(m).toEqual({
      mode: 'edge',
      heading: 'Ethos CLI → Core package',
      source: { id: 'app-ethos', title: 'Ethos CLI' },
      target: { id: 'pkg-core', title: 'Core package' },
      label: 'Depends on',
      why: 'workspace dependency',
      shareId: 'app-ethos',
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
      const tip = tooltipText(node);
      expect(tip.title).toBe(m.title);
      expect(tip.kind).toBe(m.kind.label);
      expect(tip.summary).toBe(m.summary);
      expect(Object.keys(tip).sort()).toEqual(['kind', 'summary', 'title']);
    }
  });
});
