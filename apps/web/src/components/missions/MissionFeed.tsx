import type { MissionFeedRow } from '@ethosagent/web-contracts';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { toneIcon } from './live-tone';

// The mission-level feed (plan B3), newest first, with filter chips. Each row is the server's sentence
// (`missionFeedOf`), the same words `ethos missions watch` appends. Goal internals (tool calls, turn
// text, plan steps) never reach it; a row that names a goal links to it.

export type FeedFilter = 'all' | 'decision' | 'landing' | 'blocked' | 'budget';

export const FEED_FILTERS: ReadonlyArray<{ key: FeedFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'decision', label: 'Decisions' },
  { key: 'landing', label: 'Landing' },
  { key: 'blocked', label: 'Blocked' },
  { key: 'budget', label: 'Budget' },
];

export function filterFeed(rows: readonly MissionFeedRow[], filter: FeedFilter): MissionFeedRow[] {
  const kept = filter === 'all' ? [...rows] : rows.filter((r) => r.category === filter);
  return kept.reverse();
}

export function MissionFeed({
  rows,
  initial = 'all',
}: {
  rows: readonly MissionFeedRow[];
  initial?: FeedFilter;
}) {
  const [filter, setFilter] = useState<FeedFilter>(initial);
  const shown = filterFeed(rows, filter);
  return (
    <section className="mission-feed" data-mission-feed aria-label="Feed">
      <h3 className="mission-section-label">Feed</h3>
      <div className="missions-tabs" data-feed-filters>
        {FEED_FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            data-feed-filter={f.key}
            aria-pressed={filter === f.key}
            className={`missions-tab${filter === f.key ? ' missions-tab-on' : ''}`}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>
      {shown.length === 0 ? <div className="mission-muted">Nothing here yet.</div> : null}
      {shown.map((r) => (
        <div
          key={r.id}
          className="mission-feed-row"
          data-feed-row={r.id}
          data-feed-category={r.category}
        >
          <span className={`mission-feed-icon mission-tone-${r.tone}`} aria-hidden="true">
            {toneIcon(r.tone)}
          </span>
          <span className="mission-feed-sentence">{r.sentence}</span>
          {r.goalId ? (
            <Link className="mission-work-link" to={`/goals/${r.goalId}`}>
              Open goal
            </Link>
          ) : null}
          <span className="mission-muted mission-mono">{r.at}</span>
        </div>
      ))}
    </section>
  );
}
