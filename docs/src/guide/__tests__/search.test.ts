import { describe, expect, it } from 'vitest';
import type { Graph } from '../schema';
import { matchSet, searchNodes } from '../search';
import { GRAPH } from './graph-fixture';

/** `n` concepts titled "Spoke <i>", for cap and ordering tests. */
function spokes(n: number): Pick<Graph, 'nodes'> {
  const tools = GRAPH.nodes.find((x) => x.id === 'tools');
  if (!tools) throw new Error('fixture');
  return {
    nodes: Array.from({ length: n }, (_, i) => ({
      ...tools,
      id: `spoke-${String(i).padStart(2, '0')}`,
      title: `Spoke ${i}`,
    })),
  };
}

describe('searchNodes (NV-3)', () => {
  it('ranks a title prefix above a title substring above an id, lead or summary match', () => {
    // "agent": title prefix of both agent-loop and the loop hub; nothing else.
    expect(searchNodes(GRAPH, 'agent').map((n) => n.id)).toEqual(['section-loop', 'agent-loop']);
    // "tools": the Tools title prefix first, then the "Models & tools" substring, then the
    // agent-loop summary ("prompt, model, tools, result").
    expect(searchNodes(GRAPH, 'tools').map((n) => n.id)).toEqual([
      'tools',
      'section-models',
      'agent-loop',
    ]);
  });

  it('matches the id, the lead and the summary', () => {
    expect(searchNodes(GRAPH, 'overview').map((n) => n.id)).toEqual(['overview']);
    expect(searchNodes(GRAPH, 'whole map').map((n) => n.id)).toEqual(['overview']);
    expect(searchNodes(GRAPH, 'USER.MD').map((n) => n.id)).toEqual(['memory']);
  });

  it('returns at most 8 results', () => {
    expect(searchNodes(spokes(30), 'spoke')).toHaveLength(8);
  });

  it('is empty for no match and for a blank query (ST-2)', () => {
    expect(searchNodes(GRAPH, 'zzzz')).toEqual([]);
    expect(searchNodes(GRAPH, '   ')).toEqual([]);
  });

  it('is stable: equal scores order by weight, then id', () => {
    const ids = searchNodes(spokes(3), 'spoke').map((n) => n.id);
    expect(ids).toEqual(['spoke-00', 'spoke-01', 'spoke-02']);
  });
});

describe('matchSet', () => {
  it('holds every match, not just the first 8', () => {
    expect(matchSet(spokes(30), 'spoke').size).toBe(30);
  });

  it('is empty for a blank query', () => {
    expect(matchSet(GRAPH, '').size).toBe(0);
  });
});
