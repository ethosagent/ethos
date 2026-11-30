import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { KIND_ORDER, KIND_STYLE } from '../../guide/kinds';
import type { Graph, GraphNode } from '../../guide/schema';
import { nodeToken } from '../../guide/theme';
import styles from './app.module.css';
import KindGlyph from './KindGlyph';

// The keyboard and screen-reader layer (D5): WebGL is not DOM, so the canvas is aria-hidden
// and this listbox is the accessible map. One tab stop (roving tabindex), grouped by kind.
// Focusing a row sets `hovered`, so the 3D view shows that node's label; opening a node in
// 3D moves the tab stop here. The rail is visually hidden until it has focus.

export interface NodeNavProps {
  graph: Pick<Graph, 'nodes'>;
  selected: string | null;
  hovered: string | null;
  onOpen(id: string): void;
  onHover(id: string | null): void;
}

export const navId = (id: string) => `nodenav-${id}`;

export default function NodeNav({ graph, selected, onOpen, onHover }: NodeNavProps) {
  const groups = KIND_ORDER.map((kind) => ({
    kind,
    nodes: graph.nodes.filter((n) => n.kind === kind),
  })).filter((g) => g.nodes.length > 0);
  const flat: GraphNode[] = groups.flatMap((g) => g.nodes);
  const root = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(null);

  // A click on the canvas (or a neighbour, or a search hit) moves the tab stop to that node.
  useEffect(() => {
    if (selected !== null) setCursor(selected);
  }, [selected]);

  const stop = flat.find((n) => n.id === (cursor ?? selected))?.id ?? flat[0]?.id;

  const moveTo = (node: GraphNode | undefined) => {
    if (!node) return;
    setCursor(node.id);
    root.current?.querySelector<HTMLElement>(`#${navId(node.id)}`)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>, node: GraphNode) => {
    const i = flat.indexOf(node);
    const g = groups.findIndex((grp) => grp.nodes.includes(node));
    switch (event.key) {
      case 'ArrowDown':
        moveTo(flat[Math.min(i + 1, flat.length - 1)]);
        break;
      case 'ArrowUp':
        moveTo(flat[Math.max(i - 1, 0)]);
        break;
      case 'Home':
        moveTo(flat[0]);
        break;
      case 'End':
        moveTo(flat[flat.length - 1]);
        break;
      case 'PageDown':
        moveTo(groups[Math.min(g + 1, groups.length - 1)]?.nodes[0]);
        break;
      case 'PageUp':
        moveTo(groups[Math.max(g - 1, 0)]?.nodes[0]);
        break;
      case 'Enter':
      case ' ':
        onOpen(node.id);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <div ref={root} className={styles.nav} data-nodenav="">
      <div
        role="listbox"
        aria-label={`Map nodes, ${graph.nodes.length}`}
        className={styles.navList}
      >
        {groups.map(({ kind, nodes }) => (
          // biome-ignore lint/a11y/useSemanticElements: a listbox group is not a form fieldset
          <div key={kind} role="group" aria-label={KIND_STYLE[kind].label}>
            <p className={styles.navHeading} aria-hidden="true">
              {KIND_STYLE[kind].label}
            </p>
            {nodes.map((node) => (
              <div
                key={node.id}
                id={navId(node.id)}
                role="option"
                aria-selected={node.id === selected}
                tabIndex={node.id === stop ? 0 : -1}
                className={styles.navRow}
                onClick={() => onOpen(node.id)}
                onKeyDown={(e) => onKeyDown(e, node)}
                onFocus={() => onHover(node.id)}
                onBlur={() => onHover(null)}
              >
                <KindGlyph kind={node.kind} token={nodeToken(node)} />
                {node.title}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
