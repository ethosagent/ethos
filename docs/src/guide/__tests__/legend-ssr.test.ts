import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import Legend from '../../components/Guide/Legend';
import { EDGE_KINDS, EDGE_LABELS, KIND_STYLE, NODE_KINDS } from '../kinds';
import { html, noop } from './ui-helpers';

// NV-2, NV-5, NV-6, ST-2, CP-2: the legend lists every kind, with fade chips.

function render(over: Partial<Parameters<typeof Legend>[0]> = {}): string {
  return html(
    createElement(Legend, {
      fadedKinds: [],
      allFaded: false,
      depth: 1,
      onToggleKind: noop,
      onShowAll: noop,
      onSetDepth: noop,
      ...over,
    }),
  );
}

describe('Legend', () => {
  const out = render();

  it('lists every node kind with its label and the same token as the badge', () => {
    for (const kind of NODE_KINDS) {
      expect(out, kind).toContain(KIND_STYLE[kind].label);
      expect(out, kind).toContain(`var(${KIND_STYLE[kind].token})`);
    }
  });

  it('lists every edge kind with its outgoing label', () => {
    for (const kind of EDGE_KINDS) expect(out, kind).toContain(EDGE_LABELS[kind].outgoing);
  });

  it('kind chips are toggles with aria-pressed (true while shown)', () => {
    expect(out.match(/aria-pressed="true"/g)).toHaveLength(NODE_KINDS.length);
    const faded = render({ fadedKinds: ['tool'] });
    expect(faded.match(/aria-pressed="false"/g)).toHaveLength(1);
  });

  it('shows the neighbour depth (NV-6)', () => {
    expect(out).toContain('Depth 1');
    expect(render({ depth: 2 })).toContain('Depth 2');
  });

  it('says so when every kind is faded, with a Show all button (ST-2)', () => {
    expect(out).not.toContain('Every kind is faded');
    const all = render({ fadedKinds: [...NODE_KINDS], allFaded: true });
    expect(all).toContain('Every kind is faded.');
    expect(all).toMatch(/<button[^>]*>Show all<\/button>/);
  });
});
