import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import ListView from '../../components/Guide/ListView';
import { badgeLabel } from '../sections';
import { GRAPH } from './graph-fixture';
import { A, html, noop } from './ui-helpers';

// MB-1, MB-2, MB-3, PF-5, ST-2: list mode for narrow screens and no-WebGL.

function render(over: Partial<Parameters<typeof ListView>[0]> = {}): string {
  return html(
    createElement(ListView, {
      graph: GRAPH,
      query: '',
      matches: undefined,
      selected: null,
      webgl: false,
      tour: null,
      onOpen: noop,
      onShowMap: noop,
      onClearSearch: noop,
      ...over,
    }),
  );
}

describe('ListView', () => {
  const out = render();

  it('has a row button per node with title, section badge and lead (MB-2)', () => {
    expect(out.match(/data-row/g)).toHaveLength(GRAPH.nodes.length);
    for (const n of GRAPH.nodes) {
      expect(out).toContain(n.title.replace('&', '&amp;'));
      expect(out).toContain(n.lead);
      expect(out).toContain(badgeLabel(n, GRAPH).replace('&', '&amp;'));
    }
    expect(out).toMatch(/<button[^>]*data-row/);
  });

  it('lists rows in section order: root, then each hub and its members', () => {
    const ids = [...out.matchAll(/data-kind="(\w+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(['root', 'section', 'concept', 'concept', 'section', 'concept']);
  });

  it('shows the desktop nudge only when WebGL is available (MB-3)', () => {
    expect(out).not.toContain('The 3D map needs a wider screen.');
    const nudge = render({ webgl: true });
    expect(nudge).toContain('The 3D map needs a wider screen.');
    expect(nudge).toMatch(/<button[^>]*>Show map anyway<\/button>/);
  });

  it('marks the selected row', () => {
    expect(render({ selected: 'tools' })).toContain('aria-current="true"');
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
