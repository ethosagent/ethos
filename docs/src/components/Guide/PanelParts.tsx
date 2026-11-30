import { useRef, useState } from 'react';
import { groupNeighbours } from '../../guide/neighbours';
import type { NodePanel } from '../../guide/panel-model';
import { ANNOUNCE } from '../../guide/state';
import { nodeToken } from '../../guide/theme';
import styles from './app.module.css';
import type { DetailPanelProps } from './DetailPanel';
import type { LinkComponentType } from './GuideIndex';
import KindGlyph from './KindGlyph';

// The larger blocks of the click panel: a link that is internal or external, the snippet
// with its copy fallback (F11), and the neighbour groups (F12).

export function Snippet({
  snippet,
  Link,
  copy,
  announce,
}: {
  snippet: NonNullable<NodePanel['snippet']>;
  Link: LinkComponentType;
  copy: DetailPanelProps['copy'];
  announce: DetailPanelProps['announce'];
}) {
  const code = useRef<HTMLElement>(null);
  const onCopy = async () => {
    if (await copy(snippet.code)) {
      announce('Snippet copied.');
      return;
    }
    // F11: when the clipboard refuses, select the text so Ctrl+C works.
    const el = code.current;
    const selection = globalThis.getSelection?.();
    if (el && selection) {
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    announce(ANNOUNCE.copyFailed);
  };
  return (
    <div data-field="snippet" className={styles.snippet}>
      <div className={styles.snippetBar}>
        <span className={styles.mono}>{snippet.lang}</span>
        <button type="button" className={styles.textButton} onClick={onCopy}>
          Copy
        </button>
      </div>
      <pre>
        <code ref={code}>{snippet.code}</code>
      </pre>
      <p className={styles.from}>
        From: <Link to={snippet.from}>{snippet.from}</Link>
      </p>
    </div>
  );
}

export function Neighbours({
  model,
  graph,
  onOpen,
  onHover,
}: Pick<DetailPanelProps, 'graph' | 'onOpen' | 'onHover'> & { model: NodePanel }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const groups = expanded.size > 0 ? groupNeighbours(graph, model.id, expanded) : model.neighbours;
  if (groups.length === 0) return null;
  return (
    <div data-field="neighbours">
      {groups.map((group) => (
        <section key={group.label} aria-label={group.label}>
          <h3 className={styles.groupHeading}>
            {group.label} <span className={styles.count}>{group.count}</span>
          </h3>
          <ul className={styles.neighbourRows}>
            {group.rows.map((row) => (
              <li key={`${row.node.id}-${row.edge.kind}-${row.edge.source}`}>
                <button
                  type="button"
                  className={styles.neighbour}
                  onClick={() => onOpen(row.node.id)}
                  onFocus={() => onHover(row.node.id)}
                  onBlur={() => onHover(null)}
                >
                  <span className={styles.neighbourName}>
                    <KindGlyph kind={row.node.kind} token={nodeToken(row.node)} />
                    {row.node.title}
                  </span>
                  <span className={styles.why}>{row.edge.why}</span>
                </button>
              </li>
            ))}
          </ul>
          {group.hasMore ? (
            <button
              type="button"
              className={styles.textButton}
              onClick={() => setExpanded(new Set([...expanded, group.label]))}
            >
              Show all {group.count}
            </button>
          ) : null}
        </section>
      ))}
    </div>
  );
}
