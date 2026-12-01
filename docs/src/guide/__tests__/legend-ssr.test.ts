import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import Legend from '../../components/Guide/Legend';
import { EDGE_KINDS, EDGE_LABELS, SECTION_TOKEN } from '../kinds';
import { GRAPH } from './graph-fixture';
import { html, noop } from './ui-helpers';

// NV-2, NV-6, CP-2, plan D8: the legend lists the numbered sections with their colour swatch,
// and a section entry focuses that section.

function render(over: Partial<Parameters<typeof Legend>[0]> = {}): string {
  return html(
    createElement(Legend, {
      graph: GRAPH,
      selected: null,
      depth: 1,
      onOpen: noop,
      onSetDepth: noop,
      ...over,
    }),
  );
}

describe('Legend', () => {
  const out = render();

  it('lists each section numbered, in order, with its swatch token and member count', () => {
    expect(out).toContain('>03</span> Agent loop');
    expect(out).toContain('>04</span> Models &amp; tools');
    expect(out.indexOf('Agent loop')).toBeLessThan(out.indexOf('Models &amp; tools'));
    expect(out).toContain(`var(${SECTION_TOKEN.loop})`);
    expect(out).toContain(`var(${SECTION_TOKEN.models})`);
    expect(out).toMatch(/Agent loop <span[^>]*>2<\/span>/);
  });

  it('a section entry is a button, pressed while that section is selected', () => {
    expect(out.match(/aria-pressed="false"/g)).toHaveLength(2);
    const pressed = render({ selected: 'section-models' });
    expect(pressed.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(out).toContain('Click a section to focus it.');
  });

  it('lists every edge kind with its outgoing label', () => {
    for (const kind of EDGE_KINDS) expect(out, kind).toContain(EDGE_LABELS[kind].outgoing);
  });

  it('shows the neighbour depth (NV-6)', () => {
    expect(out).toContain('Depth 1');
    expect(render({ depth: 2 })).toContain('Depth 2');
  });
});
