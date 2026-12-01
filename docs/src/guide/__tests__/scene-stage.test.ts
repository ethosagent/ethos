import { describe, expect, it } from 'vitest';
import { edgeHoverText } from '../../components/Guide/SceneStage';
import { EDGE_KINDS, EDGE_LABELS } from '../kinds';
import { GRAPH } from './graph-fixture';

describe('edgeHoverText (CP-20)', () => {
  it('shows both titles, the outgoing label and the why', () => {
    const e = GRAPH.edges.find((x) => x.kind === 'connects');
    if (!e) throw new Error('fixture has no connects edge');
    const title = (id: string) => GRAPH.nodes.find((n) => n.id === id)?.title;
    expect(edgeHoverText(GRAPH, e)).toBe(
      `${title(e.source)} → ${title(e.target)} · Connected sections: ${e.why}`,
    );
  });

  it('uses the label of every edge kind and falls back to the id for a missing node', () => {
    for (const kind of EDGE_KINDS) {
      const text = edgeHoverText(GRAPH, { source: 'x-a', target: 'x-b', kind, why: 'because' });
      expect(text).toBe(`x-a → x-b · ${EDGE_LABELS[kind].outgoing}: because`);
    }
  });
});
