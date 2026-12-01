import { EDGE_KINDS, EDGE_LABELS, padNumber } from '../../guide/kinds';
import type { Graph } from '../../guide/schema';
import { nodeToken, sectionGroups } from '../../guide/sections';
import styles from './app.module.css';
import KindGlyph from './KindGlyph';

// NV-2, plan D8: the seven numbered sections with their colour swatch (the same KindGlyph and
// token as the hub mesh and the panel badge, CP-2), every link kind, and the neighbour depth.
// A section entry opens its hub, so the map focuses that section and labels its members.

export interface LegendProps {
  graph: Pick<Graph, 'nodes'>;
  selected: string | null;
  depth: 1 | 2;
  onOpen(id: string): void;
  onSetDepth(depth: 1 | 2): void;
}

export default function Legend({ graph, selected, depth, onOpen, onSetDepth }: LegendProps) {
  return (
    <section className={styles.legend} aria-label="Legend">
      <h2 className={styles.microHeading}>Sections</h2>
      <p className={styles.note}>Click a section to focus it.</p>
      <ul className={styles.chips}>
        {sectionGroups(graph).map(({ hub, members }) => (
          <li key={hub.id}>
            <button
              type="button"
              className={styles.chip}
              aria-pressed={selected === hub.id}
              onClick={() => onOpen(hub.id)}
            >
              <KindGlyph kind={hub.kind} token={nodeToken(hub)} />
              <span className={styles.mono}>{padNumber(hub.number ?? 0)}</span> {hub.title}{' '}
              <span className={styles.count}>{members.length}</span>
            </button>
          </li>
        ))}
      </ul>
      <h2 className={styles.microHeading}>Links</h2>
      <ul className={styles.edgeList}>
        {EDGE_KINDS.map((kind) => (
          <li key={kind}>
            <span className={styles.edgeName}>{EDGE_LABELS[kind].outgoing}</span>
            {EDGE_LABELS[kind].incoming === EDGE_LABELS[kind].outgoing ? null : (
              <span className={styles.edgeBack}> / {EDGE_LABELS[kind].incoming}</span>
            )}
          </li>
        ))}
      </ul>
      <h2 className={styles.microHeading}>Neighbours</h2>
      <p className={styles.note}>
        <span className={styles.mono}>Depth {depth}</span>{' '}
        <button
          type="button"
          className={styles.textButton}
          onClick={() => onSetDepth(depth === 1 ? 2 : 1)}
        >
          {depth === 1 ? 'Show two hops' : 'Show one hop'}
        </button>
      </p>
    </section>
  );
}
