import { KIND_ORDER, KIND_STYLE } from '../../guide/kinds';
import type { Graph } from '../../guide/schema';
import { nodeToken } from '../../guide/theme';
import styles from './app.module.css';
import KindGlyph from './KindGlyph';
import TourBar, { type TourBarProps } from './TourBar';

// MB-1, MB-2, MB-3, PF-5, ST-2: list mode, for narrow screens and for browsers without
// WebGL. Dense 44px rows with the summary inline, so nothing is hover-only. A faded kind
// stays in the list and reads dim; a search narrows the list to its matches.

export interface ListViewProps {
  graph: Pick<Graph, 'nodes'>;
  query: string;
  /** The search match set while `query` has text, else undefined. */
  matches: ReadonlySet<string> | undefined;
  fadedKinds: readonly string[];
  allFaded: boolean;
  selected: string | null;
  /** True when the map could be drawn but the screen is narrow: shows the nudge. */
  webgl: boolean;
  /** Props for the stepper card while a tour runs. */
  tour: TourBarProps | null;
  onOpen(id: string): void;
  onShowMap(): void;
  onClearSearch(): void;
  onShowAll(): void;
}

export default function ListView({
  graph,
  query,
  matches,
  fadedKinds,
  allFaded,
  selected,
  webgl,
  tour,
  onOpen,
  onShowMap,
  onClearSearch,
  onShowAll,
}: ListViewProps) {
  const rows = KIND_ORDER.flatMap((kind) => graph.nodes.filter((n) => n.kind === kind)).filter(
    (n) => matches === undefined || matches.has(n.id),
  );
  return (
    <div className={styles.list}>
      {webgl ? (
        <p className={styles.note}>
          The 3D map needs a wider screen.{' '}
          <button type="button" className={styles.textButton} onClick={onShowMap}>
            Show map anyway
          </button>
        </p>
      ) : null}
      {tour ? <TourBar {...tour} /> : null}
      {allFaded ? (
        <p className={styles.note}>
          Every kind is faded.{' '}
          <button type="button" className={styles.textButton} onClick={onShowAll}>
            Show all
          </button>
        </p>
      ) : null}
      {query.trim() !== '' && rows.length === 0 ? (
        <p className={styles.note}>
          No matches.{' '}
          <button type="button" className={styles.textButton} onClick={onClearSearch}>
            Clear search
          </button>
        </p>
      ) : null}
      <ul className={styles.rows} aria-label={`Map nodes, ${rows.length}`}>
        {rows.map((node) => (
          <li key={node.id}>
            <button
              type="button"
              data-row=""
              data-dim={fadedKinds.includes(node.kind) ? 'true' : undefined}
              aria-current={node.id === selected ? 'true' : undefined}
              className={styles.row}
              onClick={() => onOpen(node.id)}
            >
              <span className={styles.rowHead}>
                <span className={styles.rowTitle}>{node.title}</span>
                <span className={styles.rowKind} style={{ color: `var(${nodeToken(node)})` }}>
                  <KindGlyph kind={node.kind} token={nodeToken(node)} />
                  {KIND_STYLE[node.kind].label}
                </span>
              </span>
              <span className={styles.rowSummary}>{node.summary}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
