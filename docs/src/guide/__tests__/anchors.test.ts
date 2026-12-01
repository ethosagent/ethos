import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import GuideIndex from '../../components/Guide/GuideIndex';
import { pageAnchors } from '../anchors';
import { GRAPH } from './graph-fixture';

function A(props: { to: string; children?: ReactNode }) {
  return createElement('a', { href: props.to }, props.children);
}

const idsIn = (html: string) => [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

// SH-1 / E1: Docusaurus' onBrokenAnchors only knows the anchors /guide reports. This pins the
// reported list to what GuideIndex really renders, in both directions.
describe('pageAnchors', () => {
  const html = renderToStaticMarkup(createElement(GuideIndex, { graph: GRAPH, LinkComponent: A }));

  it('lists exactly the ids GuideIndex renders', () => {
    expect([...pageAnchors(GRAPH)].sort()).toEqual([...idsIn(html)].sort());
  });

  it('has no duplicates', () => {
    const all = pageAnchors(GRAPH);
    expect(new Set(all).size).toBe(all.length);
  });

  it('covers the node, tour-step and page anchors that links point at', () => {
    const all = new Set(pageAnchors(GRAPH));
    for (const n of GRAPH.nodes) expect(all.has(n.id)).toBe(true);
    for (let i = 1; i <= GRAPH.tour.steps.length; i++) expect(all.has(`tour-${i}`)).toBe(true);
    expect(all.has('tour')).toBe(true);
    expect(all.has('index')).toBe(true);
  });
});
