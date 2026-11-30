import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import ListView from '../../components/Guide/ListView';
import { KIND_STYLE } from '../kinds';
import { GRAPH } from './graph-fixture';
import { A, html, noop } from './ui-helpers';

// MB-1, MB-2, MB-3, PF-5, ST-2: list mode for narrow screens and no-WebGL.

function render(over: Partial<Parameters<typeof ListView>[0]> = {}): string {
  return html(
    createElement(ListView, {
      graph: GRAPH,
      query: '',
      matches: undefined,
      fadedKinds: [],
      allFaded: false,
      selected: null,
      webgl: false,
      tour: null,
      onOpen: noop,
      onShowMap: noop,
      onClearSearch: noop,
      onShowAll: noop,
      ...over,
    }),
  );
}

describe('ListView', () => {
  const out = render();

  it('has a row button per node with title, kind badge and summary (MB-2)', () => {
    expect(out.match(/data-row/g)).toHaveLength(GRAPH.nodes.length);
    for (const n of GRAPH.nodes) {
      expect(out).toContain(n.title);
      expect(out).toContain(n.summary);
      expect(out).toContain(KIND_STYLE[n.kind].label);
    }
    expect(out).toMatch(/<button[^>]*data-row/);
  });

  it('shows the desktop nudge only when WebGL is available (MB-3)', () => {
    expect(out).not.toContain('The 3D map needs a wider screen.');
    const nudge = render({ webgl: true });
    expect(nudge).toContain('The 3D map needs a wider screen.');
    expect(nudge).toMatch(/<button[^>]*>Show map anyway<\/button>/);
  });

  it('marks the selected row', () => {
    expect(render({ selected: 'researcher' })).toContain('aria-current="true"');
  });

  it('keeps faded kinds in the list but marks them dim (fade, do not hide)', () => {
    const faded = render({ fadedKinds: ['tool'] });
    expect(faded.match(/data-row/g)).toHaveLength(GRAPH.nodes.length);
    expect(faded.match(/data-dim="true"/g)).toHaveLength(1);
  });

  it('lists only the matches while a query has text', () => {
    const q = render({ query: 'loop', matches: new Set(['agent-loop']) });
    expect(q.match(/data-row/g)).toHaveLength(1);
  });

  it('says so when nothing matches, with a Clear search button (ST-2)', () => {
    const none = render({ query: 'zzz', matches: new Set() });
    expect(none).toContain('No matches.');
    expect(none).toMatch(/<button[^>]*>Clear search<\/button>/);
  });

  it('says so when every kind is faded (ST-2)', () => {
    const all = render({ allFaded: true });
    expect(all).toContain('Every kind is faded.');
    expect(all).toContain('>Show all<');
  });

  it('renders the tour stepper card above the rows when a tour runs (MB-1)', () => {
    const tour = render({
      tour: {
        graph: GRAPH,
        step: 0,
        variant: 'stepper',
        LinkComponent: A,
        onBack: noop,
        onNext: noop,
        onEnd: noop,
        onChapter: noop,
        onDetails: noop,
      },
    });
    expect(tour).toContain('data-variant="stepper"');
    expect(tour.indexOf('data-variant="stepper"')).toBeLessThan(tour.indexOf('data-row'));
  });
});
