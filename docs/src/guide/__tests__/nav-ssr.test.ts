import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import NodeNav from '../../components/Guide/NodeNav';
import { KIND_STYLE } from '../kinds';
import { GRAPH } from './graph-fixture';
import { html, noop } from './ui-helpers';

// D5 "Keyboard and screen readers": NodeNav is the accessible map (the canvas is aria-hidden).

function render(selected: string | null, hovered: string | null = null): string {
  return html(
    createElement(NodeNav, { graph: GRAPH, selected, hovered, onOpen: noop, onHover: noop }),
  );
}

describe('NodeNav', () => {
  const out = render('researcher');

  it('is a listbox labelled with the node count', () => {
    expect(out).toContain('role="listbox"');
    expect(out).toContain(`aria-label="Map nodes, ${GRAPH.nodes.length}"`);
  });

  it('has exactly one tab stop, on the selected node', () => {
    expect(out.match(/tabindex="0"/g)).toHaveLength(1);
    expect(out).toMatch(
      /id="nodenav-researcher"[^>]*tabindex="0"|tabindex="0"[^>]*id="nodenav-researcher"/,
    );
  });

  it('falls back to the first node when nothing is selected', () => {
    const none = render(null);
    expect(none.match(/tabindex="0"/g)).toHaveLength(1);
    expect(none).toMatch(
      /id="nodenav-agent-loop"[^>]*tabindex="0"|tabindex="0"[^>]*id="nodenav-agent-loop"/,
    );
  });

  it('marks only the selected node aria-selected', () => {
    expect(out.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(out).toMatch(
      /aria-selected="true"[^>]*id="nodenav-researcher"|id="nodenav-researcher"[^>]*aria-selected="true"/,
    );
  });

  it('groups nodes by kind, one labelled group per kind present', () => {
    const kinds = new Set(GRAPH.nodes.map((n) => n.kind));
    for (const kind of kinds) expect(out).toContain(`aria-label="${KIND_STYLE[kind].label}"`);
    expect(out.match(/role="group"/g)).toHaveLength(kinds.size);
  });

  it('lists every node as an option', () => {
    expect(out.match(/role="option"/g)).toHaveLength(GRAPH.nodes.length);
    for (const n of GRAPH.nodes) expect(out).toContain(n.title);
  });

  it('is the rail that is visually hidden until it gets focus', () => {
    expect(out).toContain('data-nodenav');
  });
});
