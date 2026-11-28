import type { DesktopStepWire } from '@ethosagent/web-contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { rpc } from '../../rpc';
import { stepIndexAfterKey } from './desktop-view';

// The step list beside a frame preview (plan 08 Task 6.5). Dense rows, no
// cards. Arrow keys step through; the list is one focus stop, like a listbox.

export function stepRowText(step: DesktopStepWire): string {
  const approval = step.approval === 'none' ? '' : ` · ${step.approval}`;
  return `${step.runSeq}.${step.step} · ${step.actor} · ${step.tool} · ${step.effect}${approval}`;
}

export function DesktopReplayView({
  steps,
  index,
  onIndex,
  hasMore,
  loadingMore,
  onLoadMore,
}: {
  steps: readonly DesktopStepWire[];
  index: number;
  onIndex: (next: number) => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  if (steps.length === 0) {
    return <p className="desktop-replay-empty">No steps recorded for this desktop yet.</p>;
  }
  const current = steps[Math.min(index, steps.length - 1)];
  return (
    <div className="desktop-replay">
      <div className="desktop-replay-list-wrap">
        <div
          className="desktop-replay-list"
          role="listbox"
          aria-label="Recorded steps"
          tabIndex={0}
          aria-activedescendant={`desktop-step-${index}`}
          onKeyDown={(event) => {
            const next = stepIndexAfterKey(index, event.key, steps.length);
            if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
              event.preventDefault();
              onIndex(next);
            }
          }}
        >
          {steps.map((step, i) => (
            <div
              // (runSeq, step) is unique per desktop: the manager owns the sequence.
              key={`${step.runSeq}.${step.step}`}
              id={`desktop-step-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === index}
              className={`desktop-replay-row${i === index ? ' desktop-replay-row-selected' : ''}`}
              onClick={() => onIndex(i)}
              onKeyDown={() => undefined}
            >
              {stepRowText(step)}
            </div>
          ))}
        </div>
        {hasMore ? (
          <button
            type="button"
            className="desktop-stage-btn"
            onClick={onLoadMore}
            disabled={loadingMore}
          >
            {loadingMore ? 'Loading…' : 'Load more'}
          </button>
        ) : null}
      </div>
      <div className="desktop-replay-preview">
        {current?.frame ? (
          <img
            className="desktop-replay-frame"
            src={current.frame}
            alt={`Desktop after step ${current.step} of run ${current.runSeq}`}
          />
        ) : (
          <p className="desktop-replay-empty">No frame was recorded for this step.</p>
        )}
      </div>
    </div>
  );
}

export function DesktopReplay({ sessionId }: { sessionId: string }) {
  const [index, setIndex] = useState(0);
  const query = useInfiniteQuery({
    queryKey: ['desktop', 'steps', sessionId],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      rpc.desktop.steps({ sessionId, limit: 200, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.next ?? undefined,
    refetchOnWindowFocus: false,
    retry: false,
  });
  if (query.isError) {
    return (
      <p className="desktop-replay-empty">
        {query.error instanceof Error ? query.error.message : 'The replay could not be loaded.'}
      </p>
    );
  }
  const steps = query.data?.pages.flatMap((page) => page.steps) ?? [];
  return (
    <DesktopReplayView
      steps={steps}
      index={index}
      onIndex={setIndex}
      hasMore={query.hasNextPage}
      loadingMore={query.isFetchingNextPage}
      onLoadMore={() => void query.fetchNextPage()}
    />
  );
}
