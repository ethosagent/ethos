import { parseHash } from './deep-link';
import { EDGE_LABELS, type EdgeKind, KIND_STYLE, NODE_KINDS, type NodeKind } from './kinds';
import { neighbourIds } from './neighbours';
import type { Graph } from './schema';
import { firstStepOfChapter } from './tour';

// The /guide reducer (D5): selection, trail, tour, search, filter, depth, hover, mode, notice.
// Pure: the app owns the URL and calls `hashChanged`; the scene reads the state.

export type StateGraph = Pick<Graph, 'nodes' | 'edges' | 'tour'>;

export interface EdgeRef {
  source: string;
  target: string;
  kind: EdgeKind;
}

/** Structured, never a markdown string: `id` is shown as a React text child (GuideApp NoticeBody). */
export type Notice =
  | { kind: 'unknown-id'; id: string }
  | { kind: 'invalid-id' }
  | { kind: 'no-webgl' };

export interface GuideState {
  readonly selected: string | null;
  readonly selectedEdge: EdgeRef | null;
  /** The last 3 opened nodes, deduplicated, most recent last (F2). */
  readonly trail: readonly string[];
  /** 0-based step; null until the user starts a tour (TR-1). */
  readonly tour: { readonly step: number } | null;
  readonly query: string;
  readonly fadedKinds: readonly NodeKind[];
  /** Every kind faded: the UI says "Every kind is faded. Show all" (ST-2). */
  readonly allFaded: boolean;
  readonly depth: 1 | 2;
  readonly hovered: string | null;
  readonly mode: 'map' | 'list';
  readonly notice: Notice | null;
}

export type GuideAction =
  | { type: 'open'; id: string }
  | { type: 'openEdge'; edge: EdgeRef }
  | { type: 'close' }
  | { type: 'hashChanged'; hash: string }
  | { type: 'tourStart'; at?: number }
  | { type: 'tourNext' }
  | { type: 'tourBack' }
  | { type: 'tourGoChapter'; chapter: string }
  | { type: 'tourEnd' }
  | { type: 'search'; query: string }
  | { type: 'toggleKind'; kind: NodeKind }
  | { type: 'setDepth'; depth: 1 | 2 }
  | { type: 'hover'; id: string | null }
  | { type: 'setMode'; mode: 'map' | 'list'; notice?: Notice | null }
  | { type: 'esc' };

export const TRAIL_MAX = 3;

/** Fixed live-region strings that are not derived from a state change. */
export const ANNOUNCE = {
  linkCopied: 'Link copied.',
  copyFailed: 'Press Ctrl+C to copy.',
  showingList: 'Showing the list.',
  invalidId: 'That is not a node id.',
} as const;

export function initialState(): GuideState {
  return {
    selected: null,
    selectedEdge: null,
    trail: [],
    tour: null,
    query: '',
    fadedKinds: [],
    allFaded: false,
    depth: 1,
    hovered: null,
    mode: 'map',
    notice: null,
  };
}

function pushTrail(trail: readonly string[], id: string): readonly string[] {
  return [...trail.filter((t) => t !== id), id].slice(-TRAIL_MAX);
}

function select(state: GuideState, id: string): GuideState {
  return {
    ...state,
    selected: id,
    selectedEdge: null,
    trail: pushTrail(state.trail, id),
    notice: null,
  };
}

function atStep(graph: StateGraph, state: GuideState, step: number): GuideState {
  const last = graph.tour.steps.length - 1;
  if (last < 0) return state;
  const at = Math.min(Math.max(step, 0), last);
  const stop = graph.tour.steps[at];
  if (!stop) return state;
  return { ...select(state, stop.node), tour: { step: at } };
}

function closed(state: GuideState): GuideState {
  return { ...state, selected: null, selectedEdge: null, tour: null };
}

export function guideReducer(
  graph: StateGraph,
  state: GuideState,
  action: GuideAction,
): GuideState {
  const known = (id: string) => graph.nodes.some((n) => n.id === id);
  switch (action.type) {
    case 'open':
      return known(action.id) ? select(state, action.id) : state;

    case 'openEdge': {
      const { source, target, kind } = action.edge;
      if (!graph.edges.some((e) => e.source === source && e.target === target && e.kind === kind)) {
        return state;
      }
      return { ...state, selected: null, selectedEdge: { source, target, kind }, notice: null };
    }

    case 'close':
      // Closing during a tour ends it: a tour without a selected stop has nothing to show.
      return state.selected === null && state.selectedEdge === null && state.tour === null
        ? state
        : closed(state);

    case 'hashChanged': {
      const target = parseHash(action.hash, graph);
      switch (target.kind) {
        case 'none':
          return { ...closed(state), notice: null };
        case 'node':
          return select(state, target.id);
        case 'tour':
          return atStep(graph, state, target.step);
        case 'unknown':
          return { ...closed(state), notice: { kind: 'unknown-id', id: target.id } };
        case 'invalid':
          return { ...closed(state), notice: { kind: 'invalid-id' } };
      }
      return state;
    }

    case 'tourStart':
      return atStep(graph, state, action.at ?? 0);
    case 'tourNext':
      return state.tour ? atStep(graph, state, state.tour.step + 1) : state;
    case 'tourBack':
      return state.tour ? atStep(graph, state, state.tour.step - 1) : state;
    case 'tourGoChapter': {
      const step = firstStepOfChapter(graph.tour, action.chapter);
      return state.tour && step !== null ? atStep(graph, state, step) : state;
    }
    case 'tourEnd':
      // TR-5: leaving the tour keeps the user on the current node.
      return state.tour ? { ...state, tour: null } : state;

    case 'search':
      return action.query === state.query ? state : { ...state, query: action.query };

    case 'toggleKind': {
      const set = new Set(state.fadedKinds);
      if (set.has(action.kind)) set.delete(action.kind);
      else set.add(action.kind);
      const fadedKinds = NODE_KINDS.filter((k) => set.has(k));
      return { ...state, fadedKinds, allFaded: fadedKinds.length === NODE_KINDS.length };
    }

    case 'setDepth':
      return action.depth === state.depth ? state : { ...state, depth: action.depth };

    case 'hover': {
      if (action.id !== null && !known(action.id)) return state;
      return action.id === state.hovered ? state : { ...state, hovered: action.id };
    }

    case 'setMode':
      return { ...state, mode: action.mode, notice: action.notice ?? null };

    case 'esc': {
      // The 4-step chain (D5): search text, then the tour, then the panel, then nothing.
      if (state.query !== '') return { ...state, query: '' };
      if (state.tour) return { ...state, tour: null };
      if (state.selected !== null || state.selectedEdge !== null) return closed(state);
      return state;
    }
  }
}

function trimStop(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/**
 * The aria-live string for a transition, or null. Priority: notice, tour step,
 * opened node or edge, list fallback.
 */
export function announce(state: GuideState, prev: GuideState, graph: StateGraph): string | null {
  if (state.notice && state.notice !== prev.notice) {
    switch (state.notice.kind) {
      case 'unknown-id':
        return `No node called ${state.notice.id}.`;
      case 'invalid-id':
        return ANNOUNCE.invalidId;
      case 'no-webgl':
        return ANNOUNCE.showingList;
    }
  }
  if (state.tour && state.tour.step !== prev.tour?.step) {
    const step = graph.tour.steps[state.tour.step];
    if (step) {
      return `Tour step ${state.tour.step + 1} of ${graph.tour.steps.length}: ${trimStop(step.title)}`;
    }
  }
  if (state.selected !== null && state.selected !== prev.selected) {
    const node = graph.nodes.find((n) => n.id === state.selected);
    if (node) {
      const count = neighbourIds(graph, node.id).size;
      return `Opened ${node.title}. ${KIND_STYLE[node.kind].label}. ${count} ${count === 1 ? 'neighbour' : 'neighbours'}.`;
    }
  }
  const edge = state.selectedEdge;
  if (edge && edge !== prev.selectedEdge) {
    const title = (id: string) => graph.nodes.find((n) => n.id === id)?.title ?? id;
    return `Opened ${title(edge.source)} to ${title(edge.target)}. ${EDGE_LABELS[edge.kind].outgoing}.`;
  }
  if (state.mode === 'list' && prev.mode !== 'list') return ANNOUNCE.showingList;
  return null;
}
