import { describe, expect, it } from 'vitest';
import {
  desiredHash,
  focusFor,
  initGuideState,
  matchesFor,
  tourBarProps,
} from '../../components/Guide/guide-init';
import { hashToRead, hashToWrite } from '../../components/Guide/use-guide-env';
import { guideReducer } from '../state';
import { GRAPH } from './graph-fixture';
import { A, noop, stateAfter } from './ui-helpers';

// The shell's pure decisions: first state, hash loop-breaking, scene focus. The hooks that
// call them only run in a browser, so these carry TR-1, TR-7, SH-1, ST-2, ST-3 and G1.

const WIDE = { webgl: true, narrow: false };

describe('initGuideState', () => {
  it('starts with no tour and no selection (TR-1)', () => {
    const s = initGuideState(GRAPH, '', WIDE);
    expect(s.tour).toBeNull();
    expect(s.selected).toBeNull();
    expect(s.mode).toBe('map');
  });

  it('opens a node from the hash on the first render (SH-1)', () => {
    expect(initGuideState(GRAPH, '#researcher', WIDE).selected).toBe('researcher');
  });

  it('#tour-3 starts the tour at step 3 (TR-7)', () => {
    expect(initGuideState(GRAPH, '#tour-3', WIDE).tour).toEqual({ step: 2 });
  });

  it('an unknown id keeps the whole map and sets the notice (ST-2)', () => {
    const s = initGuideState(GRAPH, '#nope', WIDE);
    expect(s.selected).toBeNull();
    expect(s.notice).toEqual({ kind: 'unknown-id', id: 'nope' });
  });

  it('no WebGL: list mode with the notice (ST-3); narrow: list mode, no notice', () => {
    const none = initGuideState(GRAPH, '', { webgl: false, narrow: false });
    expect(none.mode).toBe('list');
    expect(none.notice).toEqual({ kind: 'no-webgl' });
    const narrow = initGuideState(GRAPH, '', { webgl: true, narrow: true });
    expect(narrow.mode).toBe('list');
    expect(narrow.notice).toBeNull();
  });
});

describe('hash loop', () => {
  it('desiredHash: tour step, node, edge source, or nothing', () => {
    expect(desiredHash(stateAfter())).toBe('');
    expect(desiredHash(stateAfter({ type: 'open', id: 'toolset' }))).toBe('#toolset');
    expect(desiredHash(stateAfter({ type: 'tourStart', at: 1 }))).toBe('#tour-2');
    const edge = { source: 'app-ethos', target: 'pkg-core', kind: 'depends-on' } as const;
    expect(desiredHash(stateAfter({ type: 'openEdge', edge }))).toBe('#app-ethos');
  });

  it('opening a node pushes, so browser Back walks the nodes (CP-14)', () => {
    expect(hashToWrite('#toolset', '#agent-loop')).toBe('push');
    expect(hashToWrite('#toolset', '')).toBe('push');
  });

  it('tour steps, a close and leaving the tour replace', () => {
    expect(hashToWrite('#tour-2', '#tour-1')).toBe('replace');
    expect(hashToWrite('', '#toolset')).toBe('replace');
    expect(hashToWrite('#toolset', '#tour-4')).toBe('replace');
  });

  it('writes nothing when the bar already matches', () => {
    expect(hashToWrite('#toolset', '#toolset')).toBeNull();
  });

  it('our own write coming back as a location change is not re-read', () => {
    expect(hashToRead('#toolset', '#toolset')).toBeNull();
    expect(hashToRead('#', '')).toBeNull();
  });

  it('a browser Back to another hash is read once', () => {
    expect(hashToRead('#agent-loop', '#toolset')).toBe('#agent-loop');
  });

  it('an unknown id: the notice stays, the hash is replaced, and the clear is not re-read (D5)', () => {
    const s = initGuideState(GRAPH, '#nope', WIDE);
    expect(desiredHash(s)).toBe('');
    expect(hashToWrite('', '#nope')).toBe('replace');
    expect(hashToRead('', '')).toBeNull();
    expect(s.notice).not.toBeNull();
  });
});

describe('scene focus', () => {
  it('matchesFor is undefined for an empty or blank query, else the match set (G1)', () => {
    expect(matchesFor(GRAPH, '')).toBeUndefined();
    expect(matchesFor(GRAPH, '   ')).toBeUndefined();
    expect(matchesFor(GRAPH, 'loop')?.has('agent-loop')).toBe(true);
    expect(matchesFor(GRAPH, 'zzzz')?.size).toBe(0);
  });

  it('a blank query dims nothing; text dims every non-match (NV-3)', () => {
    const none = focusFor(GRAPH, stateAfter(), undefined);
    expect(none.dim.size).toBe(0);
    const hit = focusFor(GRAPH, stateAfter(), matchesFor(GRAPH, 'loop'));
    expect(hit.dim.has('agent-loop')).toBe(false);
    expect(hit.dim.has('toolset')).toBe(true);
  });

  it('a tour step highlights its nodes and an open edge focuses both ends (CP-20, TR-3)', () => {
    const tour = focusFor(GRAPH, stateAfter({ type: 'tourStart', at: 2 }), undefined);
    expect(tour.focus.has('tool-bash')).toBe(true);
    expect(tour.focus.has('researcher')).toBe(true);
    const edge = stateAfter({
      type: 'openEdge',
      edge: { source: 'app-ethos', target: 'pkg-core', kind: 'depends-on' },
    });
    const focus = focusFor(GRAPH, edge, undefined);
    expect(focus.focus.has('app-ethos')).toBe(true);
    expect(focus.focus.has('pkg-core')).toBe(true);
  });
});

describe('tourBarProps', () => {
  it('is null until a tour runs (TR-1)', () => {
    expect(tourBarProps(GRAPH, stateAfter(), 'map', A, noop)).toBeNull();
  });

  it('is the bar over the map and the stepper over the list (MB-1)', () => {
    const state = stateAfter({ type: 'tourStart' });
    expect(tourBarProps(GRAPH, state, 'map', A, noop)?.variant).toBe('bar');
    expect(tourBarProps(GRAPH, state, 'list', A, noop)?.variant).toBe('stepper');
  });

  it('wires Next, Back, End and Chapters to the reducer', () => {
    const seen: string[] = [];
    const props = tourBarProps(GRAPH, stateAfter({ type: 'tourStart' }), 'map', A, (a) =>
      seen.push(a.type === 'tourGoChapter' ? `${a.type}:${a.chapter}` : a.type),
    );
    props?.onNext();
    props?.onBack();
    props?.onEnd();
    props?.onChapter('loop');
    expect(seen).toEqual(['tourNext', 'tourBack', 'tourEnd', 'tourGoChapter:loop']);
  });
});

describe('focus memo inputs', () => {
  it('a hover changes none of the fields GuideApp memoises focus on', () => {
    const before = stateAfter(
      { type: 'open', id: 'agent-loop' },
      { type: 'toggleKind', kind: 'tool' },
    );
    const after = guideReducer(GRAPH, before, { type: 'hover', id: 'researcher' });
    expect(after.hovered).toBe('researcher');
    for (const key of ['selected', 'selectedEdge', 'depth', 'fadedKinds', 'tour'] as const) {
      expect(Object.is(after[key], before[key]), key).toBe(true);
    }
    expect(focusFor(GRAPH, after, undefined)).toEqual(focusFor(GRAPH, before, undefined));
  });
});
