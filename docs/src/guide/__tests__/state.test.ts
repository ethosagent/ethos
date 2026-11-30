import { describe, expect, it } from 'vitest';
import { NODE_KINDS } from '../kinds';
import {
  ANNOUNCE,
  announce,
  type GuideAction,
  type GuideState,
  guideReducer,
  initialState,
} from '../state';
import { GRAPH } from './graph-fixture';

function run(state: GuideState, ...actions: GuideAction[]): GuideState {
  return actions.reduce((s, a) => guideReducer(GRAPH, s, a), state);
}
const start = initialState();

describe('initialState (TR-1)', () => {
  it('has no selection and no tour', () => {
    expect(start.selected).toBeNull();
    expect(start.tour).toBeNull();
    expect(start.trail).toEqual([]);
    expect(start.allFaded).toBe(false);
    expect(start.depth).toBe(1);
  });

  it('an empty hash does not start a tour (TR-1)', () => {
    expect(run(start, { type: 'hashChanged', hash: '' }).tour).toBeNull();
    expect(run(start, { type: 'hashChanged', hash: '#' }).tour).toBeNull();
  });
});

describe('open and close', () => {
  it('open selects a node and records the trail', () => {
    const s = run(start, { type: 'open', id: 'agent-loop' });
    expect(s.selected).toBe('agent-loop');
    expect(s.trail).toEqual(['agent-loop']);
  });

  it('ignores an unknown id', () => {
    expect(run(start, { type: 'open', id: 'nope' })).toBe(start);
  });

  it('trail is deduplicated (most recent last) and holds at most 3 (CP-14)', () => {
    const open = (id: string): GuideAction => ({ type: 'open', id });
    const s = run(
      start,
      open('agent-loop'),
      open('toolset'),
      open('researcher'),
      open('tool-bash'),
    );
    expect(s.trail).toEqual(['toolset', 'researcher', 'tool-bash']);
    const again = run(s, open('toolset'));
    expect(again.trail).toEqual(['researcher', 'tool-bash', 'toolset']);
    expect(run(again, open('toolset')).trail).toEqual(['researcher', 'tool-bash', 'toolset']);
  });

  it('close clears the selection and any edge but keeps the trail (CP-6)', () => {
    const s = run(start, { type: 'open', id: 'agent-loop' }, { type: 'close' });
    expect(s.selected).toBeNull();
    expect(s.trail).toEqual(['agent-loop']);
  });

  it('openEdge selects an edge instead of a node (CP-20)', () => {
    const edge = { source: 'app-ethos', target: 'pkg-core', kind: 'depends-on' as const };
    const s = run(start, { type: 'open', id: 'agent-loop' }, { type: 'openEdge', edge });
    expect(s.selected).toBeNull();
    expect(s.selectedEdge).toEqual(edge);
    expect(run(s, { type: 'open', id: 'toolset' }).selectedEdge).toBeNull();
  });

  it('ignores an edge that is not in the graph', () => {
    const edge = { source: 'app-ethos', target: 'toolset', kind: 'depends-on' as const };
    expect(run(start, { type: 'openEdge', edge })).toBe(start);
  });
});

describe('tour (CP-13, TR-1..5)', () => {
  it('tourStart begins at step 0 and selects that step node', () => {
    const s = run(start, { type: 'tourStart' });
    expect(s.tour).toEqual({ step: 0 });
    expect(s.selected).toBe('agent-loop');
  });

  it('tourStart(at) starts at a step and clamps', () => {
    expect(run(start, { type: 'tourStart', at: 2 }).selected).toBe('tool-bash');
    expect(run(start, { type: 'tourStart', at: 99 }).tour).toEqual({ step: 3 });
    expect(run(start, { type: 'tourStart', at: -5 }).tour).toEqual({ step: 0 });
  });

  it('tourNext and tourBack move and select, clamped at both ends', () => {
    let s = run(start, { type: 'tourStart' });
    s = run(s, { type: 'tourBack' });
    expect(s.tour).toEqual({ step: 0 });
    s = run(s, { type: 'tourNext' });
    expect(s.tour).toEqual({ step: 1 });
    expect(s.selected).toBe('researcher');
    s = run(
      s,
      { type: 'tourNext' },
      { type: 'tourNext' },
      { type: 'tourNext' },
      { type: 'tourNext' },
    );
    expect(s.tour).toEqual({ step: 3 });
    expect(s.selected).toBe('agent-loop');
  });

  it('tourNext and tourBack do nothing when no tour runs', () => {
    expect(run(start, { type: 'tourNext' })).toBe(start);
    expect(run(start, { type: 'tourBack' })).toBe(start);
  });

  it('tourGoChapter jumps to the first step of that chapter', () => {
    const s = run(start, { type: 'tourStart' }, { type: 'tourGoChapter', chapter: 'loop' });
    expect(s.tour).toEqual({ step: 2 });
    expect(s.selected).toBe('tool-bash');
    expect(run(s, { type: 'tourGoChapter', chapter: 'nope' })).toBe(s);
  });

  it('tourEnd keeps the selected node (TR-5)', () => {
    const s = run(start, { type: 'tourStart', at: 1 }, { type: 'tourEnd' });
    expect(s.tour).toBeNull();
    expect(s.selected).toBe('researcher');
  });

  it('a tour step records the trail', () => {
    const s = run(start, { type: 'tourStart' }, { type: 'tourNext' }, { type: 'tourNext' });
    expect(s.trail).toEqual(['agent-loop', 'researcher', 'tool-bash']);
  });
});

describe('hashChanged (SH-1, ST-2)', () => {
  it('opens a node', () => {
    expect(run(start, { type: 'hashChanged', hash: '#toolset' }).selected).toBe('toolset');
  });

  it('starts the tour at #tour-3', () => {
    const s = run(start, { type: 'hashChanged', hash: '#tour-3' });
    expect(s.tour).toEqual({ step: 2 });
    expect(s.selected).toBe('tool-bash');
  });

  it('shows a notice for an unknown id and selects nothing', () => {
    const s = run(start, { type: 'open', id: 'toolset' }, { type: 'hashChanged', hash: '#foo' });
    expect(s.selected).toBeNull();
    expect(s.notice).toEqual({ kind: 'unknown-id', id: 'foo' });
  });

  it('a hash that is not a node id gets the generic notice, with no id in it', () => {
    const s = run(start, { type: 'hashChanged', hash: '#x%60%20**bold**%60' });
    expect(s.notice).toEqual({ kind: 'invalid-id' });
    expect(JSON.stringify(s.notice)).not.toContain('bold');
  });

  it('an empty hash closes the panel and ends a tour (browser Back to the bare page)', () => {
    const s = run(start, { type: 'tourStart', at: 1 }, { type: 'hashChanged', hash: '' });
    expect(s.selected).toBeNull();
    expect(s.tour).toBeNull();
  });

  it('opening a node clears an earlier notice', () => {
    const s = run(start, { type: 'hashChanged', hash: '#foo' }, { type: 'open', id: 'toolset' });
    expect(s.notice).toBeNull();
  });
});

describe('search, filter, depth, hover, mode', () => {
  it('search stores the query', () => {
    expect(run(start, { type: 'search', query: 'loop' }).query).toBe('loop');
  });

  it('toggleKind fades and unfades a kind; all kinds faded sets allFaded (ST-2, NV-5)', () => {
    let s = run(start, { type: 'toggleKind', kind: 'doc' });
    expect(s.fadedKinds).toEqual(['doc']);
    expect(s.allFaded).toBe(false);
    s = run(s, { type: 'toggleKind', kind: 'doc' });
    expect(s.fadedKinds).toEqual([]);
    for (const kind of NODE_KINDS) s = run(s, { type: 'toggleKind', kind });
    expect(s.allFaded).toBe(true);
    expect(run(s, { type: 'toggleKind', kind: 'tool' }).allFaded).toBe(false);
  });

  it('keeps faded kinds in the canonical kind order', () => {
    const s = run(
      start,
      { type: 'toggleKind', kind: 'doc' },
      { type: 'toggleKind', kind: 'concept' },
    );
    expect(s.fadedKinds).toEqual(['concept', 'doc']);
  });

  it('setDepth sets 1 or 2', () => {
    expect(run(start, { type: 'setDepth', depth: 2 }).depth).toBe(2);
  });

  it('hover sets and clears, ignoring unknown ids', () => {
    expect(run(start, { type: 'hover', id: 'toolset' }).hovered).toBe('toolset');
    expect(
      run(start, { type: 'hover', id: 'toolset' }, { type: 'hover', id: null }).hovered,
    ).toBeNull();
    expect(run(start, { type: 'hover', id: 'nope' })).toBe(start);
  });

  it('setMode switches and may carry a notice', () => {
    const s = run(start, { type: 'setMode', mode: 'list', notice: { kind: 'no-webgl' } });
    expect(s.mode).toBe('list');
    expect(s.notice).toEqual({ kind: 'no-webgl' });
    expect(run(s, { type: 'setMode', mode: 'map' }).notice).toBeNull();
  });
});

describe('esc: the 4-step chain (CP-6, TR-4)', () => {
  const busy = () => run(start, { type: 'tourStart', at: 1 }, { type: 'search', query: 'loop' });

  it('1: clears the search first', () => {
    const s = run(busy(), { type: 'esc' });
    expect(s.query).toBe('');
    expect(s.tour).toEqual({ step: 1 });
    expect(s.selected).toBe('researcher');
  });

  it('2: then ends the tour and keeps the node (TR-5)', () => {
    const s = run(busy(), { type: 'esc' }, { type: 'esc' });
    expect(s.tour).toBeNull();
    expect(s.selected).toBe('researcher');
  });

  it('3: then closes the panel', () => {
    const s = run(busy(), { type: 'esc' }, { type: 'esc' }, { type: 'esc' });
    expect(s.selected).toBeNull();
  });

  it('4: then does nothing (same state object)', () => {
    const closed = run(busy(), { type: 'esc' }, { type: 'esc' }, { type: 'esc' });
    expect(run(closed, { type: 'esc' })).toBe(closed);
  });

  it('closes an open edge at step 3', () => {
    const edge = { source: 'app-ethos', target: 'pkg-core', kind: 'depends-on' as const };
    expect(run(start, { type: 'openEdge', edge }, { type: 'esc' }).selectedEdge).toBeNull();
  });
});

describe('announce (CP-9)', () => {
  const next = (prev: GuideState, ...a: GuideAction[]) => run(prev, ...a);

  it('announces an opened node with kind and neighbour count', () => {
    const s = next(start, { type: 'open', id: 'pkg-core' });
    expect(announce(s, start, GRAPH)).toBe('Opened Core package. Package. 4 neighbours.');
  });

  it('uses the singular for one neighbour', () => {
    const s = next(start, { type: 'open', id: 'toolset' });
    expect(announce(s, start, GRAPH)).toBe('Opened Toolset. Concept. 1 neighbour.');
  });

  it('announces a tour step with its position and title, ahead of the node', () => {
    const s = next(start, { type: 'tourStart', at: 2 });
    expect(announce(s, start, GRAPH)).toBe('Tour step 3 of 4: Tools.');
    const s2 = next(s, { type: 'tourNext' });
    expect(announce(s2, s, GRAPH)).toBe('Tour step 4 of 4: Back to the loop.');
  });

  it('announces an unknown deep link and the list fallback', () => {
    const s = next(start, { type: 'hashChanged', hash: '#foo' });
    expect(announce(s, start, GRAPH)).toBe('No node called foo.');
    const l = next(start, { type: 'setMode', mode: 'list' });
    expect(announce(l, start, GRAPH)).toBe('Showing the list.');
  });

  it('announces nothing when nothing relevant changed', () => {
    const s = next(start, { type: 'open', id: 'pkg-core' });
    expect(announce(s, s, GRAPH)).toBeNull();
    expect(announce(next(s, { type: 'hover', id: 'toolset' }), s, GRAPH)).toBeNull();
    expect(announce(next(s, { type: 'close' }), s, GRAPH)).toBeNull();
  });

  it('keeps the fixed copy strings', () => {
    expect(ANNOUNCE.linkCopied).toBe('Link copied.');
    expect(ANNOUNCE.copyFailed).toBe('Press Ctrl+C to copy.');
  });
});
