import type { EvolutionTreeNode } from '@ethosagent/web-contracts';
import { memo, useMemo } from 'react';
import { nodeBadge, scoreChips } from '../../lib/evolution';
import { layoutLineage } from '../../lib/lineage-layout';

// The Lineage tree (plan 05 Task F3, D20): a top-down tidy tree drawn as SVG. Positions come from
// `layoutLineage` (pure, tested); colour comes from design tokens through CSS (`styles/lineage.css`).
// Every node is a focusable button-role group (aria-pressed marks the selected one): Enter or Space selects it.

const CELL_W = 168;
const CELL_H = 92;
const NODE_W = 148;
const NODE_H = 56;
const PAD = 12;

export const LineageTree = memo(function LineageTree({
  nodes,
  selectedId,
  onSelect,
}: {
  nodes: readonly EvolutionTreeNode[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const layout = useMemo(() => layoutLineage(nodes), [nodes]);
  const at = useMemo(() => new Map(layout.nodes.map((p) => [p.id, p])), [layout]);
  const px = (x: number): number => PAD + x * CELL_W;
  const py = (y: number): number => PAD + y * CELL_H;
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  return (
    <svg
      aria-label="Variant lineage"
      width={PAD * 2 + Math.max(0, layout.width - 1) * CELL_W + NODE_W}
      height={PAD * 2 + Math.max(0, layout.height - 1) * CELL_H + NODE_H}
    >
      {nodes.map((n) => {
        const child = at.get(n.id);
        const parent = n.parentId ? at.get(n.parentId) : undefined;
        if (!child || !parent) return null;
        const x1 = px(parent.x) + NODE_W / 2;
        const y1 = py(parent.y) + NODE_H;
        const x2 = px(child.x) + NODE_W / 2;
        const y2 = py(child.y);
        const mid = (y1 + y2) / 2;
        return (
          <path
            key={`e:${n.id}`}
            className="lineage-edge"
            d={`M${x1} ${y1} V${mid} H${x2} V${y2}`}
          />
        );
      })}
      {layout.nodes.map((p) => {
        const n = byId.get(p.id);
        if (!n) return null;
        const badge = nodeBadge(n);
        const chips = scoreChips(n);
        const x = px(p.x);
        const y = py(p.y);
        return (
          // biome-ignore lint/a11y/useSemanticElements: an SVG group cannot be a <button>; role + tabIndex + key handler is the SVG pattern
          <g
            key={n.id}
            role="button"
            aria-pressed={n.id === selectedId}
            tabIndex={0}
            className={`lineage-node lineage-tone-${badge.tone}${n.id === selectedId ? ' lineage-node-on' : ''}`}
            data-node-id={n.id}
            onClick={() => onSelect(n.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect(n.id);
              }
            }}
          >
            <rect x={x} y={y} width={NODE_W} height={NODE_H} rx={4} />
            <text className="lineage-node-id" x={x + 8} y={y + 18}>
              {n.id.slice(0, 8)}
            </text>
            <text className="lineage-node-badge" x={x + NODE_W - 8} y={y + 18} textAnchor="end">
              {badge.icon} {badge.word}
            </text>
            <text className="lineage-node-chips" x={x + 8} y={y + 36}>
              {chips.train}
            </text>
            <text className="lineage-node-chips" x={x + 8} y={y + 50}>
              {chips.heldout}
            </text>
          </g>
        );
      })}
    </svg>
  );
});
