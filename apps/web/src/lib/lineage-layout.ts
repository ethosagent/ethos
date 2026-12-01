// Tidy top-down layout for the Lineage tree (plan 05 Task F3). Pure: nodes in, grid positions out.
//
// A simplified Reingold-Tilford: leaves take consecutive columns left to right, a parent sits over the
// midpoint of its first and last child, and a node whose parent is not in the set (a filtered epoch)
// starts its own tree beside the previous one. Siblings keep the input order. Two nodes on one row are
// at least one column apart, so nothing overlaps (`__tests__/lineage-layout.test.ts`).

export interface LayoutInput {
  id: string;
  parentId: string | null;
}

export interface PlacedNode {
  id: string;
  /** Column, in units of one node width; fractional over a parent with an even child count. */
  x: number;
  /** Row = depth. */
  y: number;
}

export interface Layout {
  nodes: PlacedNode[];
  /** Columns used, `max x + 1` (0 when empty). */
  width: number;
  /** Rows used, `max y + 1` (0 when empty). */
  height: number;
}

export function layoutLineage(input: readonly LayoutInput[]): Layout {
  const ids = new Set(input.map((n) => n.id));
  const kids = new Map<string, string[]>();
  const roots: string[] = [];
  for (const n of input) {
    if (n.parentId !== null && ids.has(n.parentId) && n.parentId !== n.id) {
      const list = kids.get(n.parentId);
      if (list) list.push(n.id);
      else kids.set(n.parentId, [n.id]);
    } else {
      roots.push(n.id);
    }
  }

  const placed = new Map<string, PlacedNode>();
  let nextLeaf = 0;
  // Iterative post-order: a deep lineage must not overflow the call stack.
  for (const root of roots) {
    const stack: Array<{ id: string; depth: number; visited: boolean }> = [
      { id: root, depth: 0, visited: false },
    ];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (!top) break;
      const children = kids.get(top.id) ?? [];
      if (!top.visited && children.length > 0) {
        top.visited = true;
        for (let i = children.length - 1; i >= 0; i--) {
          const child = children[i];
          if (child !== undefined && !placed.has(child)) {
            stack.push({ id: child, depth: top.depth + 1, visited: false });
          }
        }
        continue;
      }
      stack.pop();
      const placedKids = children.flatMap((c) => placed.get(c) ?? []);
      const first = placedKids[0];
      const last = placedKids[placedKids.length - 1];
      const x = first && last ? (first.x + last.x) / 2 : nextLeaf++;
      placed.set(top.id, { id: top.id, x, y: top.depth });
    }
  }

  const nodes = input.flatMap((n) => placed.get(n.id) ?? []);
  let maxX = -1;
  let maxY = -1;
  for (const n of nodes) {
    if (n.x > maxX) maxX = n.x;
    if (n.y > maxY) maxY = n.y;
  }
  return {
    nodes,
    width: nodes.length === 0 ? 0 : maxX + 1,
    height: nodes.length === 0 ? 0 : maxY + 1,
  };
}
