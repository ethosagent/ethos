import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GuideAction, GuideState } from '../state';
import { guideReducer, initialState } from '../state';
import { GRAPH } from './graph-fixture';

// Shared by the T6a SSR tests: a plain-anchor Link, a no-op callback bag, and a
// state builder that goes through the real reducer.

export function A(props: { to: string; children?: ReactNode }) {
  return createElement('a', { href: props.to }, props.children);
}

export const noop = () => undefined;

export function html(element: ReturnType<typeof createElement>): string {
  return renderToStaticMarkup(element);
}

/** The state after `actions`, run through the real reducer on the fixture graph. */
export function stateAfter(...actions: GuideAction[]): GuideState {
  return actions.reduce((s, a) => guideReducer(GRAPH, s, a), initialState());
}

/** A token reader for the scene colours; the value only has to be non-empty. */
export const readToken = (_token: string) => 'rgb(10, 20, 30)';
