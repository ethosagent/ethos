import { type ReactElement, type RefObject, useEffect, useRef } from 'react';
import type { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { tooltipText } from '../../guide/panel-model';
import type { SceneHandle, SceneProps } from '../../guide/scene-api';
import { cameraFor, flyMs } from '../../guide/spatial';
import styles from './scene.module.css';
import {
  createSceneObjects,
  Disposer,
  type SceneObjects,
  shouldAnimate,
  zoomedPosition,
} from './scene-objects';

// The lazy 3D scene (plan T6b, D2, D5). three and 3d-force-graph load only here, through
// import(); no-static-three.test.ts pins that. GuideApp owns state, colours, selection and
// the fly-on-select; this component draws what it is given and reports pointer events.
// Known deviation (D5 Camera): the library tweens the camera with Quadratic.Out, hard-coded
// (three-render-objects.mjs:241), not DESIGN.md --ease. Left for T9 to judge.

const DPR_CAP = 1.5;
const IDLE_MS = 3000;
const FIT_PADDING = 40;
const FLY_SLACK_MS = 60;
const AUTO_ROTATE_SPEED = 0.5;

interface Runtime {
  colors(colors: SceneProps['colors']): void;
  state(focus: SceneProps['focus'], hovered: string | null, selected: string | null): void;
  rotate(on: boolean): void;
}

interface NodeDatum {
  id: string;
  x: number;
  y: number;
  z: number;
  fx: number;
  fy: number;
  fz: number;
}

const isOrbit = (c: object): c is OrbitControls => 'autoRotate' in c && 'target' in c;
const idOf = (n: { id?: string | number }): string | null =>
  n.id === undefined ? null : `${n.id}`;

async function loadLibs() {
  // Destructured, so the bundler keeps only what is used (D7: Scene3D chunk <= 240 KB gz).
  const { default: ForceGraph3D } = await import('3d-force-graph');
  const {
    BoxGeometry,
    BufferGeometry,
    Color,
    ConeGeometry,
    CylinderGeometry,
    DoubleSide,
    Float32BufferAttribute,
    Group,
    Line,
    LineBasicMaterial,
    Mesh,
    MeshBasicMaterial,
    MeshLambertMaterial,
    Object3D,
    OctahedronGeometry,
    Quaternion,
    RingGeometry,
    SphereGeometry,
    Vector3,
  } = await import('three');
  const { CSS2DObject, CSS2DRenderer } = await import(
    'three/examples/jsm/renderers/CSS2DRenderer.js'
  );
  const three = {
    BoxGeometry,
    BufferGeometry,
    ConeGeometry,
    CylinderGeometry,
    DoubleSide,
    Float32BufferAttribute,
    Group,
    Line,
    LineBasicMaterial,
    Mesh,
    MeshBasicMaterial,
    MeshLambertMaterial,
    OctahedronGeometry,
    Quaternion,
    RingGeometry,
    SphereGeometry,
    Vector3,
  };
  return { ForceGraph3D, three, Color, Object3D, CSS2DObject, CSS2DRenderer };
}

type Libs = Awaited<ReturnType<typeof loadLibs>>;

function start(
  host: HTMLDivElement,
  libs: Libs,
  live: RefObject<SceneProps>,
  d: Disposer,
): Runtime {
  const p = () => live.current;
  const { graph } = p();
  const css2d = new libs.CSS2DRenderer();
  css2d.domElement.className = styles.labels ?? '';
  const fg = new libs.ForceGraph3D(host, {
    controlType: 'orbit',
    rendererConfig: { antialias: true, alpha: false, powerPreference: 'low-power' },
    extraRenderers: [css2d],
  });
  const renderer = fg.renderer();
  const scene = fg.scene();
  // The library clamps to 2 once at construction (three-render-objects.mjs:467); this sticks.
  renderer.setPixelRatio(Math.min(DPR_CAP, window.devicePixelRatio || 1));
  // D5 unmount order. Registered first, so it runs last (Disposer is LIFO): every listener,
  // timer and observer below is already gone, so forceContextLoss cannot report a loss.
  let built: SceneObjects | null = null;
  d.defer(() => {
    fg._destructor();
    built?.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    css2d.domElement.remove();
    // three-render-objects sets window.scene (init); drop it so the scene can be collected.
    if (Reflect.get(window, 'scene') === scene) Reflect.deleteProperty(window, 'scene');
    host.replaceChildren();
  });
  const objects = createSceneObjects(
    libs.three,
    libs.CSS2DObject,
    document,
    graph.nodes,
    graph.edges,
    p().colors,
    { label: styles.label ?? '', edgeLabel: styles.edgeLabel ?? '' },
  );
  built = objects;

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const data: NodeDatum[] = graph.nodes.map((n) => ({
    id: n.id,
    x: n.x,
    y: n.y,
    z: n.z,
    fx: n.x,
    fy: n.y,
    fz: n.z,
  }));
  const datumById = new Map(data.map((n) => [n.id, n]));
  // Links carry node objects, not ids: with the link force off, nothing else resolves them.
  const edgeIndex = new Map<object, number>();
  const links: { source: NodeDatum; target: NodeDatum }[] = [];
  graph.edges.forEach((e, i) => {
    const source = datumById.get(e.source);
    const target = datumById.get(e.target);
    if (!source || !target) return;
    const link = { source, target };
    links.push(link);
    edgeIndex.set(link, i);
  });
  const edgeOf = (l: object) => graph.edges[edgeIndex.get(l) ?? -1];
  const fallback = new libs.Object3D();

  const tips = new Map<string, HTMLElement>();
  const nodeTip = (n: { id?: string | number }): HTMLElement | string => {
    const node = nodeById.get(idOf(n) ?? '');
    if (!node) return '';
    const cached = tips.get(node.id);
    if (cached) return cached;
    const t = tooltipText(node);
    const el = document.createElement('div');
    const rows: [string | undefined, string][] = [
      [styles.tipKind, t.kind],
      [styles.tipTitle, t.title],
      [styles.tipBody, t.summary],
    ];
    for (const [cls, text] of rows) {
      const line = document.createElement('div');
      line.className = cls ?? '';
      line.textContent = text;
      el.append(line);
    }
    tips.set(node.id, el);
    return el;
  };

  // Render loop: the library renders every frame, so pause when nothing can change (D5).
  const controls = fg.controls();
  const orbit = isOrbit(controls) ? controls : null;
  if (orbit) orbit.autoRotateSpeed = AUTO_ROTATE_SPEED;
  const loop = { hidden: document.visibilityState === 'hidden', offscreen: false, idle: false };
  let flyingUntil = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  // For the T8 smoke: what the GPU holds, the clear colour, and whether the loop runs.
  const report = () => {
    host.dataset.geometries = `${renderer.info.memory.geometries}`;
    host.dataset.clearColor = `#${renderer.getClearColor(new libs.Color()).getHexString()}`;
  };
  const sync = () => {
    const run = shouldAnimate({
      ...loop,
      flying: performance.now() < flyingUntil,
      rotating: orbit?.autoRotate === true,
    });
    if (run) fg.resumeAnimation();
    else fg.pauseAnimation();
    host.dataset.animating = `${run}`;
    if (!run) report();
  };
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (performance.now() < flyingUntil) return armIdle();
      loop.idle = true;
      sync();
    }, IDLE_MS);
  };
  const wake = () => {
    loop.idle = false;
    sync();
    armIdle();
  };
  d.defer(() => clearTimeout(idleTimer));
  // Capture phase: resume before OrbitControls sees the event, so no orbit motion is lost (T1S f).
  for (const type of ['pointerdown', 'pointermove', 'wheel']) {
    d.listen(host, type, wake, { capture: true, passive: true });
  }
  d.listen(window, 'keydown', wake);
  d.listen(document, 'visibilitychange', () => {
    loop.hidden = document.visibilityState === 'hidden';
    if (loop.hidden) sync();
    else wake();
  });
  if (typeof IntersectionObserver !== 'undefined') {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) loop.offscreen = !e.isIntersecting;
      sync();
    });
    io.observe(host);
    d.defer(() => io.disconnect());
  }
  // One resize per animation frame (PF-12).
  let resizeFrame = 0;
  const size = () => {
    resizeFrame = 0;
    const { clientWidth: w, clientHeight: h } = host;
    if (w > 0 && h > 0) fg.width(w).height(h);
    wake();
  };
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (resizeFrame === 0) resizeFrame = requestAnimationFrame(size);
    });
    ro.observe(host);
    d.defer(() => {
      ro.disconnect();
      cancelAnimationFrame(resizeFrame);
    });
  }
  d.listen(renderer.domElement, 'webglcontextlost', () => p().onContextLost());

  // getGraphBbox reads matrixWorld, which is current only after a render: fit a frame later.
  const afterFrame = (fn: () => void) =>
    requestAnimationFrame(() => {
      if (!d.disposed) fn();
    });
  const fly = (ms: number) => {
    flyingUntil = performance.now() + ms + FLY_SLACK_MS;
    wake();
  };
  const handle: SceneHandle = {
    flyTo(id) {
      const node = nodeById.get(id);
      const at = datumById.get(id);
      if (!node || !at) return;
      const { position, lookAt } = cameraFor({ ...node, x: at.x, y: at.y, z: at.z }, graph.bounds);
      const ms = flyMs(p().reducedMotion);
      fg.cameraPosition(position, lookAt, ms);
      host.dataset.cameraTarget = `${lookAt.x},${lookAt.y},${lookAt.z}`;
      fly(ms);
    },
    fit() {
      const ms = flyMs(p().reducedMotion);
      fg.zoomToFit(ms, FIT_PADDING);
      fly(ms);
    },
    zoomBy(factor) {
      const t = orbit?.target ?? { x: 0, y: 0, z: 0 };
      const target = { x: t.x, y: t.y, z: t.z };
      const ms = flyMs(p().reducedMotion);
      fg.cameraPosition(zoomedPosition(fg.cameraPosition(), target, factor), target, ms);
      fly(ms);
    },
    resetLayout() {
      for (const n of graph.nodes) {
        const at = datumById.get(n.id);
        if (!at) continue;
        at.x = at.fx = n.x;
        at.y = at.fy = n.y;
        at.z = at.fz = n.z;
      }
      // With cooldownTicks(0) this runs one tick: positions are copied, no force moves them.
      fg.d3ReheatSimulation();
      wake();
      afterFrame(() => handle.fit());
    },
  };

  let ready = false;
  fg.showNavInfo(false)
    .backgroundColor(p().colors.background)
    .width(host.clientWidth || window.innerWidth)
    .height(host.clientHeight || window.innerHeight)
    // Fixed build-time layout (D2, NV-7): no warmup, no cooldown, no forces.
    .warmupTicks(0)
    .cooldownTicks(0)
    .d3Force('charge', null)
    .d3Force('link', null)
    .d3Force('center', null)
    .nodeThreeObject((n) => objects.nodeObject(idOf(n) ?? '') ?? fallback)
    .nodeThreeObjectExtend(false)
    .linkThreeObject((l) => objects.linkObject(edgeIndex.get(l) ?? -1) ?? fallback)
    .linkThreeObjectExtend(false)
    .linkPositionUpdate((_obj, { start, end }, l) => {
      objects.positionLink(edgeIndex.get(l) ?? -1, start, end);
      return true;
    })
    .linkHoverPrecision(2)
    .nodeLabel(nodeTip)
    .enableNodeDrag(true)
    .onNodeClick((n) => {
      const id = idOf(n);
      if (id !== null) p().onNodeClick(id);
    })
    .onNodeHover((n) => p().onNodeHover(n ? idOf(n) : null))
    .onLinkClick((l) => {
      const edge = edgeOf(l);
      if (edge) p().onLinkClick(edge);
    })
    .onLinkHover((l) => {
      const edge = (l && edgeOf(l)) || null;
      objects.setHoveredEdge(edge);
      wake();
      p().onLinkHover(edge);
    })
    .onBackgroundClick(() => p().onBackgroundClick())
    .onEngineStop(() => {
      if (ready) return;
      ready = true;
      // This fires before the tick places the nodes; fit once they are drawn.
      afterFrame(() => {
        fg.zoomToFit(0, FIT_PADDING);
        wake();
        report();
        p().onReady(handle);
      });
    })
    .graphData({ nodes: data, links });

  const runtime: Runtime = {
    colors(colors) {
      objects.applyColors(colors);
      fg.backgroundColor(colors.background);
      wake();
      afterFrame(report);
    },
    state(focus, hovered, selected) {
      objects.applyState(focus, hovered, selected);
      wake();
    },
    rotate(on) {
      if (orbit) orbit.autoRotate = on;
      wake();
    },
  };
  const now = p();
  runtime.state(now.focus, now.hovered, now.selected);
  runtime.rotate(now.autoRotate && !now.reducedMotion);
  return runtime;
}

/** The handle reaches GuideApp only through `onReady`; no ref is forwarded. */
export default function Scene3D(props: SceneProps): ReactElement {
  const host = useRef<HTMLDivElement>(null);
  const live = useRef(props);
  const runtime = useRef<Runtime | null>(null);
  const { colors, focus, hovered, selected, autoRotate, reducedMotion } = props;

  useEffect(() => {
    live.current = props;
  });

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const d = new Disposer();
    loadLibs()
      .then((libs) => {
        // StrictMode's dev double-mount disposes the first mount before this resolves.
        if (!d.disposed) runtime.current = start(el, libs, live, d);
      })
      .catch(() => {
        // A failed chunk load or WebGL context creation: the shell shows the list instead.
        const unmounted = d.disposed;
        d.dispose();
        if (!unmounted) live.current.onContextLost();
      });
    return () => {
      runtime.current = null;
      d.dispose();
    };
  }, []);

  useEffect(() => {
    runtime.current?.colors(colors);
  }, [colors]);
  useEffect(() => {
    runtime.current?.state(focus, hovered, selected);
  }, [focus, hovered, selected]);
  useEffect(() => {
    runtime.current?.rotate(autoRotate && !reducedMotion);
  }, [autoRotate, reducedMotion]);

  return (
    <div
      ref={host}
      className={styles.host}
      aria-hidden="true"
      data-ethos-guide-graph={props.graph.nodes.length}
    />
  );
}
