import { useCallback, useEffect, useRef, useState } from 'react';
import { type KeyAction, keyAction } from '../../guide/keymap';
import { loadTourStep, type StorageGetter, saveTourStep } from '../../guide/safe-storage';
import type { SceneHandle } from '../../guide/scene-api';
import {
  ANNOUNCE,
  announce,
  type GuideAction,
  type GuideState,
  type StateGraph,
} from '../../guide/state';
import { type SceneColors, toSceneColors } from '../../guide/theme';

// Browser plumbing for GuideApp: media queries, the scene colours and the URL hash.
// Each hook takes its environment as an argument, so GuideApp.test can drive it without a DOM.

/** A media query that follows `change` events. `initial` wins on the server and in tests. */
export function useMedia(query: string, initial?: boolean): boolean {
  const [matches, setMatches] = useState(() => {
    if (initial !== undefined) return initial;
    return typeof globalThis.matchMedia === 'function'
      ? globalThis.matchMedia(query).matches
      : false;
  });
  useEffect(() => {
    if (typeof globalThis.matchMedia !== 'function') return;
    const list = globalThis.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

export type TokenReader = (token: string) => string;

/** Reads a CSS custom property from <html>; '' when there is no document. */
export const browserTokenReader: TokenReader = (token) =>
  typeof document === 'undefined'
    ? ''
    : getComputedStyle(document.documentElement).getPropertyValue(token);

function tryColors(read: TokenReader): SceneColors | null {
  try {
    return toSceneColors(read);
  } catch {
    // A token with no value (the stylesheet has not applied yet): the app shows the loading state.
    return null;
  }
}

/**
 * The scene colours, recomputed when Docusaurus flips `data-theme` on <html> (D5 "Theme").
 * A MutationObserver reads the variables after the attribute changes, so there is no
 * ordering race with the colour-mode context. Scene3D only applies what it is given.
 */
export function useSceneColors(read: TokenReader = browserTokenReader): SceneColors | null {
  const [colors, setColors] = useState(() => tryColors(read));
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return;
    const refresh = () => setColors(tryColors(read));
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, [read]);
  return colors;
}

export interface GuideHistory {
  push(to: { hash: string }): void;
  replace(to: { hash: string }): void;
}

export const normaliseHash = (hash: string) => (hash === '#' ? '' : hash);

/** A location change that is not our own write: hand it to the reducer. */
export function hashToRead(hash: string, written: string): string | null {
  const current = normaliseHash(hash);
  return current === written ? null : current;
}

/**
 * How to bring the address bar to `desired`, or null when it is already there. Opening a node
 * pushes, so browser Back walks the nodes; a tour step, a close and leaving the tour replace.
 */
export function hashToWrite(desired: string, written: string): 'push' | 'replace' | null {
  if (desired === written) return null;
  const replace = desired === '' || desired.startsWith('#tour') || written.startsWith('#tour');
  return replace ? 'replace' : 'push';
}

/**
 * Keeps the URL hash and the reducer in step without a loop. `written` is the hash the app
 * believes is in the address bar: a location change that matches it is our own write.
 */
export function useHashSync(opts: {
  hash: string;
  desired: string;
  history: GuideHistory;
  onHash(hash: string): void;
}): void {
  const { hash, desired, history, onHash } = opts;
  const written = useRef(normaliseHash(hash));
  const handler = useRef(onHash);
  handler.current = onHash;

  useEffect(() => {
    const read = hashToRead(hash, written.current);
    if (read === null) return;
    written.current = read;
    handler.current(read);
  }, [hash]);

  useEffect(() => {
    const how = hashToWrite(desired, written.current);
    if (how === null) return;
    written.current = desired;
    history[how]({ hash: desired });
  }, [desired, history]);
}

/** Zoom steps for `+` and `-` and the Zoom buttons. A factor above 1 moves the camera closer. */
export const ZOOM_IN = 1.25;
export const ZOOM_OUT = 0.8;

export interface GuideKeyDeps {
  tourRunning: boolean;
  /** Zoom, fit and reset only act when the 3D map is showing. */
  handle: SceneHandle | null;
  depth: 1 | 2;
  dispatch(action: GuideAction): void;
  focusSearch(): void;
  showHints(): void;
}

/** True when the key event came from inside the site's DocSearch modal: its keys are its own. */
export function inDocSearch(target: unknown): boolean {
  if (typeof target !== 'object' || target === null || !('closest' in target)) return false;
  const { closest } = target;
  return typeof closest === 'function' && closest.call(target, '.DocSearch-Container') !== null;
}

/** The bubble-phase listener: one table of key actions, always reading the latest deps. */
export function createKeyListener(latest: { current: GuideKeyDeps }) {
  return (event: KeyboardEvent) => {
    // Escape inside the DocSearch modal closes the modal, not the map's query, tour or panel.
    if (inDocSearch(event.target)) return;
    const d = latest.current;
    const action = keyAction(event, { tourRunning: d.tourRunning });
    if (action === null) return;
    const run = (fn: () => void) => {
      event.preventDefault();
      fn();
    };
    const view = d.handle;
    const table: Record<KeyAction, (() => void) | null> = {
      esc: () => d.dispatch({ type: 'esc' }),
      // Handled in `claimSearch` below, in the capture phase.
      focusSearch: null,
      startTour: () => run(() => d.dispatch({ type: 'tourStart' })),
      tourNext: () => run(() => d.dispatch({ type: 'tourNext' })),
      tourBack: () => run(() => d.dispatch({ type: 'tourBack' })),
      toggleDepth: () => run(() => d.dispatch({ type: 'setDepth', depth: d.depth === 1 ? 2 : 1 })),
      showHints: () => run(d.showHints),
      zoomIn: view ? () => run(() => view.zoomBy(ZOOM_IN)) : null,
      zoomOut: view ? () => run(() => view.zoomBy(ZOOM_OUT)) : null,
      fit: view ? () => run(() => view.fit()) : null,
      reset: view ? () => run(() => view.resetLayout()) : null,
    };
    table[action]?.();
  };
}

/** One global keydown listener (D5), always calling the latest closure. */
export function useGuideKeys(deps: GuideKeyDeps): void {
  const latest = useRef(deps);
  latest.current = deps;
  useEffect(() => {
    const listener = createKeyListener(latest);
    // The site's Algolia DocSearch also listens on `window` for `/` and Cmd/Ctrl+K and would open
    // its modal over the map (T8 smoke). Taking these two keys in the capture phase, and stopping
    // them there, leaves the map's own search with the key. Elsewhere on the site DocSearch is
    // untouched: this listener exists only while /guide is mounted.
    const claimSearch = (event: KeyboardEvent) => {
      // Inside an open DocSearch modal the keys are DocSearch's.
      if (inDocSearch(event.target)) return;
      if (keyAction(event, { tourRunning: latest.current.tourRunning }) !== 'focusSearch') return;
      event.preventDefault();
      event.stopPropagation();
      latest.current.focusSearch();
    };
    window.addEventListener('keydown', claimSearch, true);
    window.addEventListener('keydown', listener);
    return () => {
      window.removeEventListener('keydown', claimSearch, true);
      window.removeEventListener('keydown', listener);
    };
  }, []);
}

/**
 * Auto-rotate on load only (D5): it stops for good on the first pointer, wheel or key
 * input, after 30s, or once a node or tour is open.
 */
export function useAutoRotate(startsOn: boolean, interacted: boolean): boolean {
  const [spinning, setSpinning] = useState(startsOn);
  useEffect(() => {
    if (!spinning) return;
    const stop = () => setSpinning(false);
    const types = ['pointerdown', 'wheel', 'keydown'];
    const timer = setTimeout(stop, 30_000);
    for (const type of types) window.addEventListener(type, stop, { once: true });
    return () => {
      clearTimeout(timer);
      for (const type of types) window.removeEventListener(type, stop);
    };
  }, [spinning]);
  useEffect(() => {
    if (interacted) setSpinning(false);
  }, [interacted]);
  return spinning;
}

/**
 * Focus goes back to whatever opened the panel; after a canvas click (the opener is
 * <body>) it goes to NodeNav's current row (D5 "Focus on open").
 */
export function useFocusRestore(open: boolean): () => void {
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) {
      const target = opener.current;
      if (target?.isConnected && target !== document.body) target.focus();
      else document.querySelector<HTMLElement>('[data-nodenav] [tabindex="0"]')?.focus();
    }
    wasOpen.current = open;
  }, [open]);
  return useCallback(() => {
    if (open || typeof document === 'undefined') return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, [open]);
}

/** The clipboard, or `false` when there is no API or permission (the panel then selects the text). */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // No clipboard API or permission: the caller selects the text and says to press Ctrl+C.
    return false;
  }
}

/** Crossing the 768px line switches mode, unless the browser cannot draw the map at all. */
export function useModeFollowsViewport(
  narrow: boolean,
  webglOk: boolean,
  dispatch: (action: GuideAction) => void,
): void {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (webglOk) dispatch({ type: 'setMode', mode: narrow ? 'list' : 'map' });
  }, [narrow, webglOk, dispatch]);
}

/** The aria-live string: one fixed sentence per transition (CP-9). `setLive` takes the app's own. */
export function useAnnouncer(
  state: GuideState,
  graph: StateGraph,
  webglOk: boolean,
): [string, (message: string) => void] {
  const prev = useRef(state);
  const [live, setLive] = useState(() => (webglOk ? '' : ANNOUNCE.showingList));
  useEffect(() => {
    const message = announce(state, prev.current, graph);
    prev.current = state;
    if (message) setLive(message);
  }, [state, graph]);
  return [live, setLive];
}

/** The last tour step reached, saved on every step; returns a step to offer "Resume at" (TR-7). */
export function useSavedTour(
  storage: StorageGetter,
  total: number,
  step: number | null,
): number | null {
  const [saved] = useState(() => {
    const at = loadTourStep(storage);
    return at !== null && at > 0 && at < total ? at : null;
  });
  useEffect(() => {
    if (step !== null) saveTourStep(storage, step);
  }, [step, storage]);
  return saved;
}
