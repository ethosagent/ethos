import type { Graph, Tour } from './schema';

// Pure tour helpers (CP-13, TR-6, MB-1). Steps are 0-based indices; the UI
// and the URL show them 1-based.

export type TourGraph = Pick<Graph, 'nodes' | 'tour'>;

export const WORDS_PER_MINUTE = 200;
export const SWIPE_MIN_PX = 48;

function wordCount(text: string): number {
  const words = text.trim().split(/\s+/);
  return words[0] === '' ? 0 : words.length;
}

/**
 * Words a reader meets from step `from` on: each step's title and text, plus the body of
 * every node those steps visit, counted once. One formula for the build gate (V5) and the
 * "minutes left" label.
 */
export function tourWords(graph: TourGraph, from: number): number {
  const bodies = new Map(graph.nodes.map((n) => [n.id, n.body]));
  const steps = graph.tour.steps.slice(Math.max(0, from));
  let words = 0;
  for (const s of steps) words += wordCount(s.title) + wordCount(s.text);
  for (const id of new Set(steps.map((s) => s.node))) words += wordCount(bodies.get(id) ?? '');
  return words;
}

/** Minutes left from `step` to the end (the current step included): ceil(tourWords / 200). */
export function minutesLeft(graph: TourGraph, step: number): number {
  return Math.ceil(tourWords(graph, step) / WORDS_PER_MINUTE);
}

/** Every step index whose stop is this node, first one first. */
export function tourStopsFor(graph: Pick<Graph, 'tour'>, id: string): number[] {
  const out: number[] = [];
  graph.tour.steps.forEach((s, i) => {
    if (s.node === id) out.push(i);
  });
  return out;
}

export interface ChapterInfo {
  id: string;
  title: string;
  /** 1-based position among the chapters. */
  number: number;
  total: number;
}

export function chapterOf(tour: Tour, step: number): ChapterInfo | null {
  const s = tour.steps[step];
  if (!s) return null;
  const index = tour.chapters.findIndex((c) => c.id === s.chapter);
  const chapter = tour.chapters[index];
  if (!chapter) return null;
  return { id: chapter.id, title: chapter.title, number: index + 1, total: tour.chapters.length };
}

export function firstStepOfChapter(tour: Tour, chapterId: string): number | null {
  const i = tour.steps.findIndex((s) => s.chapter === chapterId);
  return i === -1 ? null : i;
}

/** A horizontal swipe of 48px or more that is mostly horizontal: left is next, right is back. */
export function swipeDirection(dx: number, dy: number): 'next' | 'back' | null {
  if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) <= Math.abs(dy)) return null;
  return dx < 0 ? 'next' : 'back';
}
