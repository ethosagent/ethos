import { EDGE_KINDS, EDGE_LABELS, KIND_ORDER, KIND_STYLE, type NodeKind } from '../../guide/kinds';
import styles from './app.module.css';
import KindGlyph from './KindGlyph';

// NV-2, NV-5, NV-6, ST-2: every node kind (a fade chip) and every edge kind, plus the
// neighbour depth. A chip fades its kind, it never hides it. The swatch is the same
// KIND_STYLE glyph and token as the node and the panel badge (CP-2).

export interface LegendProps {
  fadedKinds: readonly NodeKind[];
  allFaded: boolean;
  depth: 1 | 2;
  onToggleKind(kind: NodeKind): void;
  onShowAll(): void;
  onSetDepth(depth: 1 | 2): void;
}

export default function Legend({
  fadedKinds,
  allFaded,
  depth,
  onToggleKind,
  onShowAll,
  onSetDepth,
}: LegendProps) {
  return (
    <section className={styles.legend} aria-label="Legend">
      <h2 className={styles.microHeading}>Kinds</h2>
      <ul className={styles.chips}>
        {KIND_ORDER.map((kind) => {
          const style = KIND_STYLE[kind];
          const shown = !fadedKinds.includes(kind);
          return (
            <li key={kind}>
              <button
                type="button"
                className={styles.chip}
                aria-pressed={shown}
                onClick={() => onToggleKind(kind)}
              >
                <KindGlyph kind={kind} token={style.token} />
                {style.label}
              </button>
            </li>
          );
        })}
      </ul>
      {allFaded ? (
        <p className={styles.note}>
          Every kind is faded.{' '}
          <button type="button" className={styles.textButton} onClick={onShowAll}>
            Show all
          </button>
        </p>
      ) : null}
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
