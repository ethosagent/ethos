import type { Ref } from 'react';
import type { GraphNode } from '../../guide/schema';
import styles from './app.module.css';
import SearchBox from './SearchBox';

// The left-aligned header strip (D5 "Layout"). The title is a <p>: GuideIndex owns the
// page's only <h1>.

export interface GuideHeaderProps {
  nodes: readonly GraphNode[];
  query: string;
  results: readonly GraphNode[];
  searchRef: Ref<HTMLInputElement>;
  tourRunning: boolean;
  /** 0-based saved tour step, or null. */
  savedStep: number | null;
  totalSteps: number;
  legendOpen: boolean;
  /** `list` shows "Show map" when the browser can draw it and the screen is wide enough. */
  view: 'map' | 'list';
  canShowMap: boolean;
  onQuery(query: string): void;
  onOpen(id: string): void;
  onClearSearch(): void;
  onStartTour(at?: number): void;
  onToggleLegend(): void;
  onSetMode(mode: 'map' | 'list'): void;
}

export default function GuideHeader(props: GuideHeaderProps) {
  const { savedStep, totalSteps, view } = props;
  return (
    <header className={styles.strip}>
      <p className={styles.stripTitle}>The Ethos map</p>
      <SearchBox
        nodes={props.nodes}
        query={props.query}
        results={props.results}
        inputRef={props.searchRef}
        onQuery={props.onQuery}
        onOpen={props.onOpen}
        onClear={props.onClearSearch}
      />
      <div className={styles.stripActions}>
        {props.tourRunning ? null : (
          <>
            <button type="button" className={styles.button} onClick={() => props.onStartTour()}>
              Start tour
            </button>
            {savedStep === null ? null : (
              <button
                type="button"
                className={styles.button}
                onClick={() => props.onStartTour(savedStep)}
              >
                Resume at {savedStep + 1} / {totalSteps}
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className={styles.button}
          aria-expanded={props.legendOpen}
          onClick={props.onToggleLegend}
        >
          Legend
        </button>
        {view === 'map' ? (
          <button type="button" className={styles.button} onClick={() => props.onSetMode('list')}>
            Show list
          </button>
        ) : props.canShowMap ? (
          <button type="button" className={styles.button} onClick={() => props.onSetMode('map')}>
            Show map
          </button>
        ) : null}
      </div>
    </header>
  );
}
