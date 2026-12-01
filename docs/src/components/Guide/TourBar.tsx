import { type TouchEvent, useRef } from 'react';
import { renderMarkdownLite } from '../../guide/markdown-lite';
import { nodeToken } from '../../guide/sections';
import { chapterOf, minutesLeft, swipeDirection, type TourGraph } from '../../guide/tour';
import styles from './app.module.css';
import type { LinkComponentType } from './GuideIndex';

// TR-2, TR-6, TR-8, MB-1: `Tour · Chapter 2: The loop · 7 / 24 · ~11 min left`, Back, Next,
// a chapter jump menu and End tour. On a narrow screen the same props render a stepper card
// that carries the step text and swipes (swipeDirection in tour.ts).

export interface TourBarProps {
  graph: TourGraph;
  /** 0-based. */
  step: number;
  variant: 'bar' | 'stepper';
  LinkComponent: LinkComponentType;
  onBack(): void;
  onNext(): void;
  onEnd(): void;
  onChapter(chapterId: string): void;
  /** Stepper only: open the bottom sheet for the current stop. */
  onDetails(): void;
}

export default function TourBar({
  graph,
  step,
  variant,
  LinkComponent,
  onBack,
  onNext,
  onEnd,
  onChapter,
  onDetails,
}: TourBarProps) {
  const total = graph.tour.steps.length;
  const current = graph.tour.steps[step];
  const chapter = chapterOf(graph.tour, step);
  const stop = graph.nodes.find((n) => n.id === current?.node);
  const touch = useRef<{ x: number; y: number } | null>(null);

  const status = `Tour · Chapter ${chapter?.number ?? 1}: ${chapter?.title ?? ''} · ${step + 1} / ${total} · ~${minutesLeft(graph, step)} min left`;

  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    touch.current = t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchEnd = (e: TouchEvent) => {
    const t = e.changedTouches[0];
    const from = touch.current;
    touch.current = null;
    if (!t || !from) return;
    const dir = swipeDirection(t.clientX - from.x, t.clientY - from.y);
    if (dir === 'next') onNext();
    else if (dir === 'back') onBack();
  };

  return (
    <section
      className={styles.tourBar}
      data-variant={variant}
      style={stop ? { borderLeftColor: `var(${nodeToken(stop)})` } : undefined}
      aria-label="Guided tour"
      onTouchStart={variant === 'stepper' ? onTouchStart : undefined}
      onTouchEnd={variant === 'stepper' ? onTouchEnd : undefined}
    >
      <p className={styles.tourStatus}>{status}</p>
      {variant === 'stepper' && current ? (
        <div className={styles.tourText}>
          <h2 className={styles.tourTitle}>{current.title}</h2>
          {renderMarkdownLite(current.text, LinkComponent)}
        </div>
      ) : null}
      <div className={styles.tourActions}>
        <button type="button" className={styles.button} disabled={step <= 0} onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          className={styles.button}
          disabled={step >= total - 1}
          onClick={onNext}
        >
          Next
        </button>
        {variant === 'stepper' ? (
          <button type="button" className={styles.button} onClick={onDetails}>
            Show details
          </button>
        ) : null}
        <details className={styles.chapters}>
          <summary className={styles.button}>Chapters</summary>
          <ul className={styles.chapterList}>
            {graph.tour.chapters.map((c, i) => (
              <li key={c.id}>
                <button
                  type="button"
                  className={styles.menuItem}
                  aria-current={c.id === chapter?.id ? 'true' : undefined}
                  onClick={(e) => {
                    e.currentTarget.closest('details')?.removeAttribute('open');
                    onChapter(c.id);
                  }}
                >
                  {i + 1}. {c.title}
                </button>
              </li>
            ))}
          </ul>
        </details>
        <button type="button" className={styles.button} onClick={onEnd}>
          End tour
        </button>
      </div>
    </section>
  );
}
