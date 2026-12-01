import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import NodeNav from '../../components/Guide/NodeNav';
import { GRAPH } from './graph-fixture';
import { html, noop } from './ui-helpers';

// D5 "Keyboard and screen readers": NodeNav is the accessible map (the canvas is aria-hidden).

function render(selected: string | null, hovered: string | null = null): string {
  return html(
    createElement(NodeNav, { graph: GRAPH, selected, hovered, onOpen: noop, onHover: noop }),
  );
}

describe('NodeNav', () => {
  const out = render('tools');

  it('is a listbox labelled with the node count', () => {
    expect(out).toContain('role="listbox"');
    expect(out).toContain(`aria-label="Map nodes, ${GRAPH.nodes.length}"`);
  });

  it('has exactly one tab stop, on the selected node', () => {
    expect(out.match(/tabindex="0"/g)).toHaveLength(1);
    expect(out).toMatch(/id="nodenav-tools"[^>]*tabindex="0"|tabindex="0"[^>]*id="nodenav-tools"/);
  });

  it('falls back to the first node when nothing is selected', () => {
    const none = render(null);
    expect(none.match(/tabindex="0"/g)).toHaveLength(1);
    expect(none).toMatch(
      /id="nodenav-overview"[^>]*tabindex="0"|tabindex="0"[^>]*id="nodenav-overview"/,
    );
  });

  it('marks only the selected node aria-selected', () => {
    expect(out.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(out).toMatch(
      /aria-selected="true"[^>]*id="nodenav-tools"|id="nodenav-tools"[^>]*aria-selected="true"/,
    );
  });

  it('groups nodes by section: the root, then one numbered group per section hub', () => {
    expect(out.match(/role="group"/g)).toHaveLength(3);
    expect(out).toContain('aria-label="Ethos"');
    expect(out).toContain('aria-label="03 Agent loop"');
    expect(out).toContain('aria-label="04 Models &amp; tools"');
  });

  it('lists every node as an option', () => {
    expect(out.match(/role="option"/g)).toHaveLength(GRAPH.nodes.length);
    for (const n of GRAPH.nodes) expect(out).toContain(n.title.replace('&', '&amp;'));
  });

  it('is the rail that is visually hidden until it gets focus', () => {
    expect(out).toContain('data-nodenav');
  });
});
