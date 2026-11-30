import { type FocusSet, focusSet } from '../../guide/neighbours';
import type { Graph } from '../../guide/schema';
import { matchSet } from '../../guide/search';
import {
  type GuideAction,
  type GuideState,
  guideReducer,
  initialState,
  type StateGraph,
} from '../../guide/state';
import type { LinkComponentType } from './GuideIndex';
import type { TourBarProps } from './TourBar';
import { normaliseHash } from './use-guide-env';

// The reducer's first state and the hash it implies. Pure, so GuideApp stays a composition.

/**
 * The state at mount: list mode when WebGL is missing (with the notice) or the screen is
 * narrow, then the URL hash applied once, so a deep link opens on the first render.
 */
export function initGuideState(
  graph: StateGraph,
  hash: string,
  env: { webgl: boolean; narrow: boolean },
  patch?: Partial<GuideState>,
): GuideState {
  let state = initialState();
  if (!env.webgl) state = { ...state, mode: 'list', notice: { kind: 'no-webgl' } };
  else if (env.narrow) state = { ...state, mode: 'list' };
  if (normaliseHash(hash) !== '') state = guideReducer(graph, state, { type: 'hashChanged', hash });
  return { ...state, ...patch };
}

/** The URL hash a state should have: the tour step, else the node, else an edge's source (CP-20). */
export function desiredHash(state: GuideState): string {
  if (state.tour) return `#tour-${state.tour.step + 1}`;
  if (state.selected !== null) return `#${state.selected}`;
  if (state.selectedEdge) return `#${state.selectedEdge.source}`;
  return '';
}

/** The search match set, only while the query has text: an empty set would dim the whole map (G1). */
export function matchesFor(graph: Graph, query: string): Set<string> | undefined {
  return query.trim() === '' ? undefined : matchSet(graph, query);
}

/** The state fields `focusFor` reads: GuideApp memoises on these, so a hover is not one. */
export type FocusInput = Pick<
  GuideState,
  'selected' | 'selectedEdge' | 'depth' | 'fadedKinds' | 'tour'
>;

/**
 * What the scene draws as focus, neighbour and dim. A tour step's `highlight` and an open
 * edge's two ends join the focus. `matches` is passed only while the query has text.
 */
export function focusFor(
  graph: Graph,
  state: FocusInput,
  matches: ReadonlySet<string> | undefined,
): FocusSet {
  const step = state.tour ? graph.tour.steps[state.tour.step] : undefined;
  const edge = state.selectedEdge;
  const highlight = step?.highlight ?? (edge ? [edge.source, edge.target] : []);
  return focusSet(graph, state.selected, state.depth, state.fadedKinds, highlight, matches);
}

/** Props for TourBar: the bar over the map, or the stepper card over the list. */
export function tourBarProps(
  graph: Graph,
  state: GuideState,
  view: 'map' | 'list',
  LinkComponent: LinkComponentType,
  dispatch: (action: GuideAction) => void,
  onDetails: () => void = () => undefined,
): TourBarProps | null {
  if (!state.tour) return null;
  return {
    graph,
    step: state.tour.step,
    variant: view === 'list' ? 'stepper' : 'bar',
    LinkComponent,
    onBack: () => dispatch({ type: 'tourBack' }),
    onNext: () => dispatch({ type: 'tourNext' }),
    onEnd: () => dispatch({ type: 'tourEnd' }),
    onChapter: (chapter) => dispatch({ type: 'tourGoChapter', chapter }),
    onDetails,
  };
}
