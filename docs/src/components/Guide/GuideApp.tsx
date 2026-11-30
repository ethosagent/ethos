import {
  type ComponentType,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { parseHash } from '../../guide/deep-link';
import { panelModel } from '../../guide/panel-model';
import {
  browserStorage,
  loadHintsDismissed,
  type StorageGetter,
  saveHintsDismissed,
} from '../../guide/safe-storage';
import type { SceneHandle, SceneProps } from '../../guide/scene-api';
import type { Graph } from '../../guide/schema';
import { searchNodes } from '../../guide/search';
import { type GuideAction, type GuideState, guideReducer, type Notice } from '../../guide/state';
import { detectWebGL } from '../../guide/webgl';
import styles from './app.module.css';
import DetailPanel, { placementFor } from './DetailPanel';
import GuideHeader from './GuideHeader';
import type { LinkComponentType } from './GuideIndex';
import { desiredHash, focusFor, initGuideState, matchesFor, tourBarProps } from './guide-init';
import HintsBar from './HintsBar';
import Legend from './Legend';
import ListView from './ListView';
import NodeNav from './NodeNav';
import SceneStage from './SceneStage';
import TourBar from './TourBar';
import { detailsOpenFor, panelCloseFor } from './tour-sheet';
import {
  copyToClipboard,
  type GuideHistory,
  normaliseHash,
  type TokenReader,
  useAnnouncer,
  useAutoRotate,
  useFocusRestore,
  useGuideKeys,
  useHashSync,
  useMedia,
  useModeFollowsViewport,
  useSavedTour,
  useSceneColors,
  ZOOM_IN,
  ZOOM_OUT,
} from './use-guide-env';
import ViewControls from './ViewControls';

// The DOM shell of /guide (D5): header, legend, search, tour bar, panel, node nav, list view
// and the live region. The 3D canvas is a lazy SceneComponent that this file meets only
// through scene-api.ts. Selection lives in the URL hash; the reducer owns the rest.

const LazyScene3D = lazy(() => import('./Scene3D'));

export interface GuideEnv {
  webgl?: boolean;
  /** Viewport under 768px. */
  narrow?: boolean;
  /** Viewport under 1024px. */
  medium?: boolean;
  reducedMotion?: boolean;
}

export interface GuideAppProps {
  graph: Graph;
  /** `@docusaurus/Link` in the page; a plain anchor in tests. */
  LinkComponent: LinkComponentType;
  siteUrl: string;
  /** `useLocation()` and `useHistory()` from `@docusaurus/router`, passed in so tests need neither. */
  location: { hash: string };
  history: GuideHistory;
  SceneComponent?: ComponentType<SceneProps>;
  /** Overrides what the browser reports; unset in production. */
  env?: GuideEnv;
  readToken?: TokenReader;
  storage?: StorageGetter;
  /** A state patch applied after the hash: a test seam, and a way to restore a session. */
  initial?: Partial<GuideState>;
}

/** Runtime text (a URL hash) goes in as a JSX child, so React escapes it; never through MarkdownLite. */
function NoticeBody({ notice }: { notice: Notice }) {
  switch (notice.kind) {
    case 'unknown-id':
      return (
        <p>
          No node called <code>{notice.id}</code>. Showing the whole map.
        </p>
      );
    case 'invalid-id':
      return <p>That is not a node id. Showing the whole map.</p>;
    case 'no-webgl':
      return <p>This browser cannot draw the 3D map. Showing the list.</p>;
  }
}

export default function GuideApp({
  graph,
  LinkComponent,
  siteUrl,
  location,
  history,
  SceneComponent = LazyScene3D,
  env,
  readToken,
  storage = browserStorage,
  initial,
}: GuideAppProps) {
  const narrow = useMedia('(max-width: 767px)', env?.narrow);
  const medium = useMedia('(max-width: 1023px)', env?.medium);
  const reduced = useMedia('(prefers-reduced-motion: reduce)', env?.reducedMotion);
  const [webglOk, setWebglOk] = useState(
    () => env?.webgl ?? detectWebGL(() => document.createElement('canvas')),
  );
  const colors = useSceneColors(readToken);
  const [state, dispatch] = useReducer(
    (s: GuideState, a: GuideAction) => guideReducer(graph, s, a),
    undefined,
    () => initGuideState(graph, location.hash, { webgl: webglOk, narrow }, initial),
  );
  const view = state.mode === 'map' && webglOk ? 'map' : 'list';
  const total = graph.tour.steps.length;
  const open = state.selected !== null || state.selectedEdge !== null;
  const tourStep = state.tour?.step ?? null;

  useHashSync({
    hash: location.hash,
    desired: desiredHash(state),
    history,
    onHash: (hash) => dispatch({ type: 'hashChanged', hash }),
  });
  // Docusaurus scrolls to <article id> in the index below on every hash change (T8 smoke: it does,
  // from a layout effect of ClientLifecyclesDispatcher, a parent, so it runs after ours). A
  // passive effect runs after all layout effects of the commit, so this one has the last word.
  // The index's own anchors (#index, #kind-*) parse as `none`: leave those to the browser.
  useEffect(() => {
    if (view !== 'map' || typeof window === 'undefined') return;
    const target = parseHash(location.hash, graph);
    if (target.kind !== 'node' && target.kind !== 'tour') return;
    window.scrollTo(0, 0);
    // A hash the browser itself navigated to (address bar, another tab's link) is scrolled to by
    // the browser a moment after the router renders: go back to the map once more a frame later.
    const frame = requestAnimationFrame(() => window.scrollTo(0, 0));
    return () => cancelAnimationFrame(frame);
  }, [view, location.hash, graph]);

  useModeFollowsViewport(narrow, webglOk, dispatch);

  const [live, setLive] = useAnnouncer(state, graph, webglOk);

  const rememberOpener = useFocusRestore(open);
  const openNode = useCallback(
    (id: string) => {
      rememberOpener();
      dispatch({ type: 'open', id });
    },
    [rememberOpener],
  );

  const [handle, setHandle] = useState<SceneHandle | null>(null);
  useEffect(() => {
    if (view !== 'map') setHandle(null);
    else if (handle && state.selected !== null) handle.flyTo(state.selected);
  }, [view, handle, state.selected]);

  const spinning = useAutoRotate(
    normaliseHash(location.hash) === '',
    state.selected !== null || state.tour !== null,
  );
  const [hints, setHints] = useState(() => !loadHintsDismissed(storage));
  const [legendOpen, setLegendOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const savedStep = useSavedTour(storage, total, tourStep);
  useGuideKeys({
    tourRunning: tourStep !== null,
    handle: view === 'map' ? handle : null,
    depth: state.depth,
    dispatch,
    focusSearch: () => searchRef.current?.focus(),
    showHints: () => setHints(true),
  });

  const results = useMemo(() => searchNodes(graph, state.query), [graph, state.query]);
  const matches = useMemo(() => matchesFor(graph, state.query), [graph, state.query]);
  // Not on the whole state: a hover must not rebuild the focus set and repaint the scene.
  const { selected, selectedEdge, depth, fadedKinds, tour } = state;
  const focus = useMemo(
    () => focusFor(graph, { selected, selectedEdge, depth, fadedKinds, tour }, matches),
    [graph, selected, selectedEdge, depth, fadedKinds, tour, matches],
  );

  const model = useMemo(() => panelModel(graph, state), [graph, state]);
  const tourNode = state.tour ? graph.tour.steps[state.tour.step]?.node : undefined;
  // On a phone the stepper card carries the tour stop; a sheet would cover its buttons.
  // "Show details" on the stepper opens it for the current stop; the next step hides it again.
  const [detailsStep, setDetailsStep] = useState<number | null>(null);
  // Derived, not reset in an effect: a step change closes the sheet in the same commit.
  const detailsOpen = detailsOpenFor(detailsStep, tourStep);
  const stepperCovers =
    view === 'list' && tourNode !== undefined && tourNode === state.selected && !detailsOpen;
  const showPanel = model !== null && !stepperCovers;
  const placement = placementFor(medium);
  const tourProps = tourBarProps(graph, state, view, LinkComponent, dispatch, () =>
    setDetailsStep(tourStep),
  );
  const showAllKinds = () => {
    for (const kind of state.fadedKinds) dispatch({ type: 'toggleKind', kind });
  };
  const clearSearch = () => dispatch({ type: 'search', query: '' });
  const setMode = (mode: 'map' | 'list') => dispatch({ type: 'setMode', mode });
  const hover = (id: string | null) => dispatch({ type: 'hover', id });
  const notice: Notice | null = state.notice ?? (webglOk ? null : { kind: 'no-webgl' });
  const closePanel = panelCloseFor({
    view,
    detailsOpen,
    hideDetails: () => setDetailsStep(null),
    closeAll: () => dispatch({ type: 'close' }),
  });

  return (
    <div className={styles.root} data-view={view}>
      <GuideHeader
        query={state.query}
        results={results}
        searchRef={searchRef}
        tourRunning={state.tour !== null}
        savedStep={savedStep}
        totalSteps={total}
        legendOpen={legendOpen}
        view={view}
        canShowMap={webglOk && !narrow}
        onQuery={(query) => dispatch({ type: 'search', query })}
        onOpen={openNode}
        onClearSearch={clearSearch}
        onStartTour={(at) => dispatch({ type: 'tourStart', at })}
        onToggleLegend={() => setLegendOpen(!legendOpen)}
        onSetMode={setMode}
      />
      {notice ? (
        <div className={styles.notice} role="status">
          <NoticeBody notice={notice} />
        </div>
      ) : null}
      <div className={styles.stage} data-panel={showPanel ? placement : 'none'}>
        {view === 'map' ? (
          <>
            <NodeNav
              graph={graph}
              selected={state.selected}
              hovered={state.hovered}
              onOpen={openNode}
              onHover={hover}
            />
            <SceneStage
              SceneComponent={SceneComponent}
              graph={graph}
              colors={colors}
              focus={focus}
              hovered={state.hovered}
              selected={state.selected}
              reducedMotion={reduced}
              autoRotate={spinning && !reduced && state.selected === null && !state.tour}
              dispatch={dispatch}
              onNodeClick={openNode}
              onReady={setHandle}
              onContextLost={() => {
                setWebglOk(false);
                dispatch({ type: 'setMode', mode: 'list', notice: { kind: 'no-webgl' } });
              }}
            />
            {tourProps ? <TourBar {...tourProps} /> : null}
            <ViewControls
              onZoomIn={() => handle?.zoomBy(ZOOM_IN)}
              onZoomOut={() => handle?.zoomBy(ZOOM_OUT)}
              onFit={() => handle?.fit()}
              onReset={() => handle?.resetLayout()}
            />
            {hints ? (
              <HintsBar
                onDismiss={() => {
                  saveHintsDismissed(storage);
                  setHints(false);
                }}
              />
            ) : null}
          </>
        ) : (
          <ListView
            graph={graph}
            query={state.query}
            matches={matches}
            fadedKinds={state.fadedKinds}
            allFaded={state.allFaded}
            selected={state.selected}
            webgl={webglOk && narrow}
            tour={tourProps}
            onOpen={openNode}
            onShowMap={() => setMode('map')}
            onClearSearch={clearSearch}
            onShowAll={showAllKinds}
          />
        )}
        {legendOpen || (view === 'map' && state.allFaded) ? (
          <Legend
            fadedKinds={state.fadedKinds}
            allFaded={state.allFaded}
            depth={state.depth}
            onToggleKind={(kind) => dispatch({ type: 'toggleKind', kind })}
            onShowAll={showAllKinds}
            onSetDepth={(depth) => dispatch({ type: 'setDepth', depth })}
          />
        ) : null}
        {showPanel && model ? (
          <DetailPanel
            model={model}
            graph={graph}
            placement={placement}
            siteUrl={siteUrl}
            LinkComponent={LinkComponent}
            onClose={closePanel}
            onOpen={openNode}
            onBack={() => window.history.back()}
            onStartTour={(at) => dispatch({ type: 'tourStart', at })}
            onHover={hover}
            copy={copyToClipboard}
            announce={setLive}
          />
        ) : null}
      </div>
      <div className={styles.srOnly} role="status" aria-live="polite">
        {live}
      </div>
    </div>
  );
}
