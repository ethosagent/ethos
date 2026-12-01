import { type KeyboardEvent, type Ref, useId, useState } from 'react';
import type { GraphNode } from '../../guide/schema';
import { badgeLabel, displayTitle, nodeToken } from '../../guide/sections';
import styles from './app.module.css';
import KindGlyph from './KindGlyph';

// NV-3, ST-2: a WAI-ARIA 1.2 combobox over title, id, lead and summary. While the
// query has text the app dims every non-match on the map. `/` and Cmd/Ctrl+K focus the
// input (keymap.ts); Esc clears it through the app's Esc chain, not here.

export interface SearchBoxProps {
  /** For the section badge on each result. */
  nodes: readonly GraphNode[];
  query: string;
  results: readonly GraphNode[];
  inputRef?: Ref<HTMLInputElement>;
  onQuery(query: string): void;
  onOpen(id: string): void;
  onClear(): void;
}

export default function SearchBox({
  nodes,
  query,
  results,
  inputRef,
  onQuery,
  onOpen,
  onClear,
}: SearchBoxProps) {
  const uid = useId();
  const listId = `${uid}-results`;
  const [open, setOpen] = useState(query.trim() !== '');
  const [active, setActive] = useState(0);
  const showList = open && results.length > 0;
  const activeIndex = Math.min(active, Math.max(results.length - 1, 0));
  const current = results[activeIndex];

  const choose = (id: string) => {
    setOpen(false);
    onOpen(id);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setOpen(true);
      setActive(Math.min(activeIndex + 1, results.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(Math.max(activeIndex - 1, 0));
    } else if (event.key === 'Enter' && current) {
      event.preventDefault();
      choose(current.id);
    }
  };

  return (
    <div className={styles.search}>
      <input
        ref={inputRef}
        type="search"
        className={styles.searchInput}
        role="combobox"
        aria-label="Search the map"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showList && current ? `${uid}-${current.id}` : undefined}
        placeholder="Search the map  /"
        value={query}
        onChange={(e) => {
          setOpen(true);
          setActive(0);
          onQuery(e.target.value);
        }}
        onFocus={() => setOpen(query.trim() !== '')}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
      />
      {showList ? (
        <div id={listId} role="listbox" aria-label="Search results" className={styles.results}>
          {results.map((node, i) => (
            // mousedown, not click: the input keeps focus, so Enter and the arrows keep working
            <div
              key={node.id}
              id={`${uid}-${node.id}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === activeIndex}
              className={styles.result}
              onMouseDown={(e) => {
                e.preventDefault();
                choose(node.id);
              }}
            >
              <KindGlyph kind={node.kind} token={nodeToken(node)} />
              <span>{displayTitle(node)}</span>
              <span className={styles.resultKind}>{badgeLabel(node, { nodes })}</span>
            </div>
          ))}
        </div>
      ) : null}
      {query.trim() !== '' && results.length === 0 ? (
        <p className={styles.noMatch}>
          No matches.{' '}
          <button type="button" className={styles.textButton} onClick={onClear}>
            Clear search
          </button>
        </p>
      ) : null}
    </div>
  );
}
