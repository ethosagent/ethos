import { describe, expect, it } from 'vitest';
import { layoutLineage } from '../lineage-layout';

const at = (l: ReturnType<typeof layoutLineage>, id: string) => {
  const n = l.nodes.find((p) => p.id === id);
  if (!n) throw new Error(`no node ${id}`);
  return n;
};

describe('layoutLineage', () => {
  it('is empty for no nodes', () => {
    expect(layoutLineage([])).toEqual({ nodes: [], width: 0, height: 0 });
  });

  it('puts a lone root at the origin', () => {
    const l = layoutLineage([{ id: 'a', parentId: null }]);
    expect(l.nodes).toEqual([{ id: 'a', x: 0, y: 0 }]);
    expect([l.width, l.height]).toEqual([1, 1]);
  });

  it('centres a parent over its children, one row down per generation', () => {
    const l = layoutLineage([
      { id: 'r', parentId: null },
      { id: 'a', parentId: 'r' },
      { id: 'b', parentId: 'r' },
      { id: 'c', parentId: 'b' },
    ]);
    expect(at(l, 'a')).toMatchObject({ x: 0, y: 1 });
    expect(at(l, 'c')).toMatchObject({ x: 1, y: 2 });
    expect(at(l, 'b')).toMatchObject({ x: 1, y: 1 });
    expect(at(l, 'r').x).toBe(0.5);
    expect([l.width, l.height]).toEqual([2, 3]);
  });

  it('never puts two nodes on a row less than one column apart', () => {
    const input = [{ id: 'r', parentId: null as string | null }];
    for (let i = 0; i < 6; i++) {
      input.push({ id: `k${i}`, parentId: 'r' });
      for (let j = 0; j < i % 3; j++) input.push({ id: `k${i}.${j}`, parentId: `k${i}` });
    }
    const l = layoutLineage(input);
    for (let y = 0; y < l.height; y++) {
      const xs = l.nodes
        .filter((n) => n.y === y)
        .map((n) => n.x)
        .sort((a, b) => a - b);
      for (let i = 1; i < xs.length; i++)
        expect((xs[i] ?? 0) - (xs[i - 1] ?? 0)).toBeGreaterThanOrEqual(1);
    }
  });

  it('keeps sibling order as given and is deterministic', () => {
    const input = [
      { id: 'r', parentId: null },
      { id: 'z', parentId: 'r' },
      { id: 'a', parentId: 'r' },
    ];
    const l = layoutLineage(input);
    expect(at(l, 'z').x).toBeLessThan(at(l, 'a').x);
    expect(layoutLineage(input)).toEqual(l);
  });

  it('starts a new tree for a node whose parent is not in the set', () => {
    const l = layoutLineage([
      { id: 'a', parentId: 'gone' },
      { id: 'b', parentId: null },
    ]);
    expect(at(l, 'a')).toMatchObject({ x: 0, y: 0 });
    expect(at(l, 'b')).toMatchObject({ x: 1, y: 0 });
  });

  it('handles a 5000-deep chain without recursion', () => {
    const input = Array.from({ length: 5000 }, (_, i) => ({
      id: `n${i}`,
      parentId: i === 0 ? null : `n${i - 1}`,
    }));
    expect(layoutLineage(input).height).toBe(5000);
  });
});
