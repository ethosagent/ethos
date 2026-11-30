import { describe, expect, it } from 'vitest';
import { focusSet, groupNeighbours, neighbourIds } from '../neighbours';
import { GRAPH, hubGraph } from './graph-fixture';

describe('groupNeighbours (CP-4)', () => {
  it('groups by direction-aware label', () => {
    const groups = groupNeighbours(GRAPH, 'pkg-core');
    expect(groups.map((g) => [g.label, g.rows.map((r) => r.node.id)])).toEqual([
      ['Implements', ['agent-loop']],
      ['Used by', ['app-ethos', 'ext-anthropic']],
      ['In layer', ['layer-core']],
    ]);
  });

  it('orders groups as Implements, Implemented by, Depends on, Used by, In layer, Contains, Member of, Members, Uses tool, Used by personality, Explains, Explained by, Related', () => {
    // Every label appears somewhere in the fixture; collect the order across all nodes.
    const labelsPresent = new Set(
      GRAPH.nodes.flatMap((n) => groupNeighbours(GRAPH, n.id).map((g) => g.label)),
    );
    expect(labelsPresent).toEqual(
      new Set([
        'Implements',
        'Implemented by',
        'Depends on',
        'Used by',
        'In layer',
        'Contains',
        'Member of',
        'Members',
        'Uses tool',
        'Used by personality',
        'Explains',
        'Explained by',
        'Related',
      ]),
    );
    // A node with several groups lists them in the fixed order.
    const order = (id: string) => groupNeighbours(GRAPH, id).map((g) => g.label);
    expect(order('agent-loop')).toEqual(['Implemented by', 'Related']);
    expect(order('tool-bash')).toEqual(['Used by personality', 'Explained by']);
    expect(order('ext-anthropic')).toEqual(['Depends on', 'Member of']);
  });

  it('shows the count per group and a row carries its edge (why)', () => {
    const [group] = groupNeighbours(GRAPH, 'tool-bash');
    expect(group?.count).toBe(1);
    expect(group?.rows[0]?.edge.why).toBe('listed in toolset.yaml');
  });

  it('merges the two directions of an undirected relates edge into one Related group', () => {
    expect(groupNeighbours(GRAPH, 'toolset').map((g) => [g.label, g.count])).toEqual([
      ['Related', 1],
    ]);
    expect(groupNeighbours(GRAPH, 'agent-loop').find((g) => g.label === 'Related')?.count).toBe(1);
  });

  it('caps a group at 12 rows with hasMore and the full count', () => {
    const [group] = groupNeighbours(hubGraph(37), 'hub');
    expect(group?.label).toBe('Used by');
    expect(group?.count).toBe(37);
    expect(group?.rows).toHaveLength(12);
    expect(group?.hasMore).toBe(true);
  });

  it('shows every row once the label is expanded', () => {
    const [group] = groupNeighbours(hubGraph(37), 'hub', new Set(['Used by']));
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
    expect([...neighbourIds(GRAPH, 'pkg-core')].sort()).toEqual([
      'agent-loop',
      'app-ethos',
      'ext-anthropic',
      'layer-core',
    ]);
  });
});

describe('focusSet (CP-7, NV-5, NV-6)', () => {
  const all = GRAPH.nodes.map((n) => n.id).sort();
  const union = (f: ReturnType<typeof focusSet>) => [...f.focus, ...f.neighbour, ...f.dim].sort();

  it('depth 1: focus is the node, neighbour its direct neighbours, the rest dim', () => {
    const f = focusSet(GRAPH, 'researcher', 1, []);
    expect([...f.focus]).toEqual(['researcher']);
    expect([...f.neighbour]).toEqual(['tool-bash']);
    expect(f.dim.has('doc-quickstart')).toBe(true);
    expect(union(f)).toEqual(all);
  });

  it('depth 2 reaches neighbours of neighbours', () => {
    const f = focusSet(GRAPH, 'researcher', 2, []);
    expect([...f.neighbour].sort()).toEqual(['doc-quickstart', 'tool-bash']);
    expect(f.dim.has('doc-quickstart')).toBe(false);
  });

  it('a filter only moves nodes to dim and never removes them', () => {
    const f = focusSet(GRAPH, 'pkg-core', 1, ['app', 'doc']);
    expect(f.neighbour.has('app-ethos')).toBe(false);
    expect(f.dim.has('app-ethos')).toBe(true);
    expect(f.neighbour.has('layer-core')).toBe(true);
    expect(union(f)).toEqual(all);
  });

  it('never dims the focused node itself, even when its kind is faded', () => {
    const f = focusSet(GRAPH, 'pkg-core', 1, ['package']);
    expect(f.focus.has('pkg-core')).toBe(true);
    expect(f.dim.has('pkg-core')).toBe(false);
  });

  it('with nothing selected, only faded kinds are dim', () => {
    expect([...focusSet(GRAPH, null, 1, []).dim]).toEqual([]);
    const f = focusSet(GRAPH, null, 1, ['tool']);
    expect([...f.dim]).toEqual(['tool-bash']);
    expect(f.focus.size + f.neighbour.size).toBe(0);
  });

  it('adds tour highlights to the focus set', () => {
    const f = focusSet(GRAPH, 'tool-bash', 1, [], ['pkg-core']);
    expect(f.focus.has('pkg-core')).toBe(true);
    expect(f.neighbour.has('pkg-core')).toBe(false);
    expect(f.dim.has('pkg-core')).toBe(false);
    expect(union(f)).toEqual(all);
  });

  it('NV-3: while a query is active, non-matches are dim and matches are not', () => {
    const f = focusSet(GRAPH, null, 1, [], [], new Set(['pkg-core', 'tool-bash']));
    expect(f.dim.has('pkg-core')).toBe(false);
    expect(f.dim.has('tool-bash')).toBe(false);
    expect(f.dim.has('researcher')).toBe(true);
    expect([...f.dim].sort()).toEqual(all.filter((id) => id !== 'pkg-core' && id !== 'tool-bash'));
    // A match is drawn normally: it is not focus, neighbour or dim.
    expect(f.focus.size + f.neighbour.size).toBe(0);
  });

  it('search plus a faded kind dims matching nodes of that kind', () => {
    // pkg-core is a 'package' and tool-bash is a 'tool'. Both match; 'package' is faded.
    const f = focusSet(GRAPH, null, 1, ['package'], [], new Set(['pkg-core', 'tool-bash']));
    expect(f.dim.has('pkg-core')).toBe(true);
    expect(f.dim.has('tool-bash')).toBe(false);
    // The focused node is never dimmed, even when it matches a faded kind.
    const focused = focusSet(GRAPH, 'pkg-core', 1, ['package'], [], new Set(['pkg-core']));
    expect(focused.focus.has('pkg-core')).toBe(true);
    expect(focused.dim.has('pkg-core')).toBe(false);
  });

  it('NV-3: an empty match set dims everything; no match set changes nothing', () => {
    expect(focusSet(GRAPH, null, 1, [], [], new Set()).dim.size).toBe(all.length);
    expect(focusSet(GRAPH, null, 1, [], undefined, undefined).dim.size).toBe(0);
  });

  it('NV-3: a selected node and its highlights stay lit, and a non-matching neighbour is dim', () => {
    const f = focusSet(GRAPH, 'researcher', 1, [], ['pkg-core'], new Set(['doc-quickstart']));
    expect(f.focus.has('researcher')).toBe(true);
    expect(f.focus.has('pkg-core')).toBe(true);
    expect(f.dim.has('tool-bash')).toBe(true);
    expect(f.neighbour.has('tool-bash')).toBe(false);
    expect(f.dim.has('doc-quickstart')).toBe(false);
  });

  it('treats an unknown id like nothing selected', () => {
    expect(focusSet(GRAPH, 'nope', 1, []).focus.size).toBe(0);
  });
});
