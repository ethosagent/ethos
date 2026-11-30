import { describe, expect, it } from 'vitest';
import {
  chapterOf,
  firstStepOfChapter,
  minutesLeft,
  swipeDirection,
  tourStopsFor,
  tourWords,
} from '../tour';
import { GRAPH } from './graph-fixture';

describe('minutesLeft (TR-6)', () => {
  const words = (n: number) => Array.from({ length: n }, () => 'w').join(' ');
  const graph = {
    ...GRAPH,
    nodes: GRAPH.nodes.map((n) => ({ ...n, body: n.id === 'agent-loop' ? words(100) : '' })),
    tour: {
      chapters: GRAPH.tour.chapters,
      steps: [
        { node: 'agent-loop', chapter: 'start', title: 'a', text: words(300) },
        { node: 'toolset', chapter: 'start', title: 'b', text: words(500) },
        { node: 'agent-loop', chapter: 'loop', title: 'c', text: words(200) },
      ],
    },
  };

  // Step titles are one word each ('a', 'b', 'c'); a node body counts once however often it is visited.
  it('tourWords counts step titles, step text and each node body once', () => {
    expect(tourWords(graph, 0)).toBe(1 + 300 + 1 + 500 + 1 + 200 + 100);
    expect(tourWords(graph, 1)).toBe(1 + 500 + 1 + 200 + 100);
    expect(tourWords(graph, 2)).toBe(1 + 200 + 100);
    expect(tourWords(graph, 3)).toBe(0);
  });

  it('rounds tourWords / 200 up over the remaining steps (the current one included)', () => {
    expect(minutesLeft(graph, 0)).toBe(Math.ceil((1103 + 0) / 200));
    expect(minutesLeft(graph, 1)).toBe(Math.ceil(802 / 200));
    expect(minutesLeft(graph, 2)).toBe(Math.ceil(301 / 200));
  });

  it('is 0 past the end and never negative', () => {
    expect(minutesLeft(graph, 3)).toBe(0);
    expect(minutesLeft(graph, 99)).toBe(0);
    expect(minutesLeft(graph, -4)).toBe(minutesLeft(graph, 0));
  });
});

describe('tourStopsFor (CP-13)', () => {
  it('lists every step index for a node, first one first', () => {
    expect(tourStopsFor(GRAPH, 'agent-loop')).toEqual([0, 3]);
    expect(tourStopsFor(GRAPH, 'tool-bash')).toEqual([2]);
  });

  it('is empty for a node that is not a stop', () => {
    expect(tourStopsFor(GRAPH, 'pkg-core')).toEqual([]);
  });
});

describe('chapterOf', () => {
  it('returns the chapter, its 1-based number and total', () => {
    expect(chapterOf(GRAPH.tour, 0)).toEqual({
      id: 'start',
      title: 'Start here',
      number: 1,
      total: 2,
    });
    expect(chapterOf(GRAPH.tour, 2)).toEqual({
      id: 'loop',
      title: 'The loop',
      number: 2,
      total: 2,
    });
  });

  it('is null for a step that does not exist', () => {
    expect(chapterOf(GRAPH.tour, 9)).toBeNull();
    expect(chapterOf(GRAPH.tour, -1)).toBeNull();
  });
});

describe('firstStepOfChapter', () => {
  it('finds the first step of a chapter, or null', () => {
    expect(firstStepOfChapter(GRAPH.tour, 'loop')).toBe(2);
    expect(firstStepOfChapter(GRAPH.tour, 'nope')).toBeNull();
  });
});

describe('swipeDirection (MB-1)', () => {
  it('swipes left to go next and right to go back at 48px or more', () => {
    expect(swipeDirection(-48, 0)).toBe('next');
    expect(swipeDirection(-120, 30)).toBe('next');
    expect(swipeDirection(48, 0)).toBe('back');
    expect(swipeDirection(200, -10)).toBe('back');
  });

  it('ignores short swipes and mostly vertical ones', () => {
    expect(swipeDirection(-47, 0)).toBeNull();
    expect(swipeDirection(60, 60)).toBeNull();
    expect(swipeDirection(-60, 90)).toBeNull();
    expect(swipeDirection(0, 0)).toBeNull();
  });
});
