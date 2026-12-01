import { describe, expect, it } from 'vitest';
import { focusSet, groupNeighbours, neighbourIds } from '../neighbours';
import type { Graph } from '../schema';
import { GRAPH } from './graph-fixture';

/** A hub with `n` concept members, for cap tests. */
function hubGraph(n: number): Pick<Graph, 'nodes' | 'edges'> {
  const base = GRAPH.nodes.find((x) => x.id === 'section-loop');
  const concept = GRAPH.nodes.find((x) => x.id === 'tools');
  if (!base || !concept) throw new Error('fixture');
  const spokes = Array.from({ length: n }, (_, i) => ({
    ...concept,
    id: `spoke-${String(i).padStart(2, '0')}`,
    title: `Spoke ${i}`,
  }));
  return {
    nodes: [{ ...base, id: 'hub' }, ...spokes],
    edges: spokes.map((s) => ({ source: s.id, target: 'hub', kind: 'part-of' as const, why: 'x' })),
  };
}

describe('groupNeighbours (CP-4)', () => {
  it('groups by direction-aware label', () => {
    expect(
      groupNeighbours(GRAPH, 'section-loop').map((g) => [g.label, g.rows.map((r) => r.node.id)]),
    ).toEqual([
      ['Part of', ['overview']],
      ['Contains', ['agent-loop', 'memory']],
      ['Connected sections', ['section-models']],
    ]);
  });

  it('orders groups as Part of, Contains, Connected sections, Related', () => {
    const order = (id: string) => groupNeighbours(GRAPH, id).map((g) => g.label);
    expect(order('agent-loop')).toEqual(['Part of', 'Related']);
    expect(order('overview')).toEqual(['Contains']);
    expect(order('section-models')).toEqual(['Part of', 'Contains', 'Connected sections']);
  });

  it('shows the count per group and a row carries its edge (why)', () => {
    const group = groupNeighbours(GRAPH, 'agent-loop').find((g) => g.label === 'Related');
    expect(group?.count).toBe(2);
    expect(group?.rows.map((r) => r.edge.why)).toEqual([
      'the loop reads memory',
      'the loop runs tools',
    ]);
  });

  it('merges both directions of an undirected edge into one group', () => {
    expect(groupNeighbours(GRAPH, 'tools').map((g) => [g.label, g.direction])).toEqual([
      ['Part of', 'outgoing'],
      ['Related', 'both'],
    ]);
    expect(groupNeighbours(GRAPH, 'section-models').at(-1)?.direction).toBe('both');
  });

  it('caps a group at 12 rows with hasMore and the full count', () => {
    const [group] = groupNeighbours(hubGraph(37), 'hub');
    expect(group?.label).toBe('Contains');
    expect(group?.count).toBe(37);
    expect(group?.rows).toHaveLength(12);
    expect(group?.hasMore).toBe(true);
  });

  it('shows every row once the label is expanded', () => {
    const [group] = groupNeighbours(hubGraph(37), 'hub', new Set(['Contains']));
    expect(group?.rows).toHaveLength(37);
    expect(group?.hasMore).toBe(false);
  });

  it('does not flag hasMore at exactly 12', () => {
    const [group] = groupNeighbours(hubGraph(12), 'hub');
    expect(group?.rows).toHaveLength(12);
    expect(group?.hasMore).toBe(false);
  });

  it('is empty for an unknown id', () => {
    expect(groupNeighbours(GRAPH, 'nope')).toEqual([]);
  });
});

describe('groupNeighbours cap (S1)', () => {
  it('cap: Infinity returns every row and no hasMore', () => {
    const [group] = groupNeighbours(hubGraph(37), 'hub', new Set(), Infinity);
    expect(group?.rows).toHaveLength(37);
    expect(group?.count).toBe(37);
    expect(group?.hasMore).toBe(false);
  });
});

describe('neighbourIds', () => {
  it('counts each neighbour once, in either direction', () => {
    expect([...neighbourIds(GRAPH, 'section-loop')].sort()).toEqual([
      'agent-loop',
      'memory',
      'overview',
      'section-models',
    ]);
  });
});

describe('focusSet (CP-7)', () => {
  const all = GRAPH.nodes.map((n) => n.id).sort();
  const union = (f: ReturnType<typeof focusSet>) => [...f.focus, ...f.neighbour, ...f.dim].sort();

  it('depth 1: focus is the node, neighbour its direct neighbours, the rest dim', () => {
    const f = focusSet(GRAPH, 'tools', 1);
    expect([...f.focus]).toEqual(['tools']);
    expect([...f.neighbour].sort()).toEqual(['agent-loop', 'section-models']);
    expect(f.dim.has('memory')).toBe(true);
    expect(union(f)).toEqual(all);
  });

  it('selecting a section hub makes its members neighbours (their labels show)', () => {
    const f = focusSet(GRAPH, 'section-loop', 1);
    expect(f.neighbour.has('agent-loop')).toBe(true);
    expect(f.neighbour.has('memory')).toBe(true);
    expect(f.dim.has('tools')).toBe(true);
  });

  it('depth 2 reaches neighbours of neighbours', () => {
    const f = focusSet(GRAPH, 'tools', 2);
    expect(f.neighbour.has('memory')).toBe(true);
    expect(f.dim.has('memory')).toBe(false);
  });

  it('with nothing selected, nothing is dim', () => {
    const f = focusSet(GRAPH, null, 1);
    expect(f.dim.size + f.focus.size + f.neighbour.size).toBe(0);
  });

  it('adds tour highlights to the focus set', () => {
    const f = focusSet(GRAPH, 'tools', 1, ['memory']);
    expect(f.focus.has('memory')).toBe(true);
    expect(f.neighbour.has('memory')).toBe(false);
    expect(f.dim.has('memory')).toBe(false);
    expect(union(f)).toEqual(all);
  });

  it('NV-3: while a query is active, non-matches are dim and matches are not', () => {
    const f = focusSet(GRAPH, null, 1, [], new Set(['tools', 'memory']));
    expect([...f.dim].sort()).toEqual(all.filter((id) => id !== 'tools' && id !== 'memory'));
    expect(f.focus.size + f.neighbour.size).toBe(0);
  });

  it('NV-3: an empty match set dims everything; no match set changes nothing', () => {
    expect(focusSet(GRAPH, null, 1, [], new Set()).dim.size).toBe(all.length);
    expect(focusSet(GRAPH, null, 1, [], undefined).dim.size).toBe(0);
  });

  it('NV-3: a selected node and its highlights stay lit, and a non-matching neighbour is dim', () => {
    const f = focusSet(GRAPH, 'tools', 1, ['memory'], new Set(['overview']));
    expect(f.focus.has('tools')).toBe(true);
    expect(f.focus.has('memory')).toBe(true);
    expect(f.dim.has('agent-loop')).toBe(true);
    expect(f.dim.has('overview')).toBe(false);
  });

  it('treats an unknown id like nothing selected', () => {
    expect(focusSet(GRAPH, 'nope', 1).focus.size).toBe(0);
  });
});
