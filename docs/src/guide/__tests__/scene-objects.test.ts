import { describe, expect, it, vi } from 'vitest';
import {
  Disposer,
  EDGE_LABEL_HIDDEN,
  EDGE_LABEL_MAX,
  edgeColor,
  edgeLabelText,
  edgeState,
  GEOMETRY_BUDGET,
  labelState,
  type MaterialKey,
  materialColor,
  meshScale,
  nodeColor,
  nodeState,
  paintKey,
  recolor,
  SHAPES,
  SLAB_HIT_PENALTY,
  scaleLineThreshold,
  shapeOf,
  shouldAnimate,
  sinkBehindNodes,
  zoomedPosition,
} from '../../components/Guide/scene-objects';
import { KIND_STYLE, NODE_KINDS } from '../kinds';
import { focusSet } from '../neighbours';
import { nodeRadius } from '../spatial';
import { dim, type SceneColors } from '../theme';
import { GRAPH, NODES } from './graph-fixture';

// T6b pure parts. scene-objects.ts imports three only as types, so these run in node
// with no WebGL. The real-browser checks (camera, geometries, heap) live in T8's smoke.

const COLORS: SceneColors = {
  background: '#101010',
  edge: '#3a3a3a',
  edgeFocus: '#9a9a98',
  label: '#e8e8e6',
  kinds: {
    concept: '#e8e8e6',
    personality: '#e8e8e6',
    layer: '#7e7e7d',
    package: '#9a9a98',
    app: '#9a9a98',
    extension: '#9a9a98',
    'extension-family': '#7e7e7d',
    tool: '#9a9a98',
    doc: '#7e7e7d',
  },
  accents: { researcher: '#4a9eff', engineer: '#4ade80', reviewer: '#f59e0b' },
};

const byId = (id: string) => {
  const n = NODES.find((x) => x.id === id);
  if (!n) throw new Error(`fixture has no ${id}`);
  return n;
};

describe('mesh mapping (CP-2: the mesh reads KIND_STYLE, like the badge and legend)', () => {
  it('every kind draws the KIND_STYLE shape', () => {
    for (const kind of NODE_KINDS) expect(shapeOf({ kind })).toBe(KIND_STYLE[kind].shape);
  });

  it('mesh scale is spatial.nodeRadius, the radius the layout collides on (G1 B4)', () => {
    for (const n of NODES) expect(meshScale(n)).toBe(nodeRadius(n));
  });

  it('only a personality paints with its accent; every other kind uses its kind tone', () => {
    expect(paintKey(byId('researcher'))).toBe('accent:researcher');
    expect(nodeColor(byId('researcher'), 'normal', COLORS)).toBe('#4a9eff');
    for (const n of NODES.filter((x) => x.kind !== 'personality')) {
      expect(paintKey(n)).toBe(`kind:${n.kind}`);
      expect(nodeColor(n, 'normal', COLORS)).toBe(COLORS.kinds[n.kind]);
    }
  });

  it('a dim node and a dim edge are blended 85% toward the background, not hidden (CP-7)', () => {
    const pkg = byId('pkg-core');
    expect(nodeColor(pkg, 'dim', COLORS)).toBe(dim(COLORS.kinds.package, COLORS.background, 0.85));
    expect(edgeColor('dim', COLORS)).toBe(dim(COLORS.edge, COLORS.background, 0.85));
    expect(edgeColor('normal', COLORS)).toBe(COLORS.edge);
    expect(edgeColor('focus', COLORS)).toBe(COLORS.edgeFocus);
  });

  it('shares geometry: one per shape plus the edge line and the ring, within the smoke budget', () => {
    expect(new Set(SHAPES).size).toBe(SHAPES.length);
    expect(new Set(NODE_KINDS.map((k) => KIND_STYLE[k].shape))).toEqual(new Set(SHAPES));
    expect(SHAPES.length + 2).toBeLessThanOrEqual(GEOMETRY_BUDGET);
    expect(GEOMETRY_BUDGET).toBe(8);
  });
});

describe('focus, dim and labels follow focusSet (CP-7, NV-3, PF-1)', () => {
  const selected = focusSet(GRAPH, 'pkg-core', 1, []);

  it('node state comes from focusSet: focus, neighbour, dim', () => {
    expect(nodeState('pkg-core', selected)).toBe('normal');
    expect(nodeState('layer-core', selected)).toBe('normal');
    expect(nodeState('researcher', selected)).toBe('dim');
  });

  it('with nothing selected and no search, nothing is dim', () => {
    const none = focusSet(GRAPH, null, 1, []);
    for (const n of NODES) expect(nodeState(n.id, none)).toBe('normal');
    for (const e of GRAPH.edges) expect(edgeState(e, none)).toBe('normal');
  });

  it('edges touching the focus are focus; every other edge is dim while selecting', () => {
    for (const e of GRAPH.edges) {
      const touches = e.source === 'pkg-core' || e.target === 'pkg-core';
      expect(edgeState(e, selected)).toBe(touches ? 'focus' : 'dim');
    }
  });

  it('search dimming (no selection): an edge is dim when either end is dim', () => {
    const search = focusSet(GRAPH, null, 1, [], [], new Set(['pkg-core', 'app-ethos']));
    const shown = GRAPH.edges.find((e) => e.source === 'app-ethos' && e.target === 'pkg-core');
    const hidden = GRAPH.edges.find((e) => e.source === 'researcher');
    if (!shown || !hidden) throw new Error('fixture edges missing');
    expect(edgeState(shown, search)).toBe('normal');
    expect(edgeState(hidden, search)).toBe('dim');
  });

  it('labels: focus and neighbours shown, degree >= 6 shown, others hidden, hovered always', () => {
    const none = focusSet(GRAPH, null, 1, []);
    expect(labelState(byId('pkg-core'), none, null)).toBe('normal'); // weight 6
    expect(labelState(byId('toolset'), none, null)).toBe('hidden');
    expect(labelState(byId('toolset'), none, 'toolset')).toBe('focus');
    expect(labelState(byId('pkg-core'), selected, null)).toBe('focus');
    expect(labelState(byId('layer-core'), selected, null)).toBe('normal');
    expect(labelState(byId('researcher'), selected, null)).toBe('hidden');
    expect(labelState(byId('researcher'), selected, 'researcher')).toBe('focus');
  });

  it('a dim high-degree node keeps a muted label so the map stays readable', () => {
    const other = focusSet(GRAPH, 'researcher', 1, []);
    expect(labelState(byId('pkg-core'), other, null)).toBe('dim');
  });
});

describe('edge labels appear only on the selected node edges (G1 ruling, CP-7)', () => {
  const dep = GRAPH.edges.find((e) => e.source === 'app-ethos' && e.target === 'pkg-core');
  const rel = GRAPH.edges.find((e) => e.kind === 'relates');
  if (!dep || !rel) throw new Error('fixture edges missing');

  it('is direction-aware relative to the selected node', () => {
    expect(edgeLabelText(dep, 'app-ethos')).toBe('Depends on');
    expect(edgeLabelText(dep, 'pkg-core')).toBe('Used by');
    expect(edgeLabelText(rel, 'toolset')).toBe('Related');
  });

  it('is hidden with no selection or on an edge that does not touch it', () => {
    expect(edgeLabelText(dep, null)).toBe(EDGE_LABEL_HIDDEN);
    expect(edgeLabelText(dep, 'researcher')).toBe(EDGE_LABEL_HIDDEN);
  });
});

describe('edge labels on a crowded node show on hover only (T9)', () => {
  const dep = GRAPH.edges.find((e) => e.source === 'app-ethos' && e.target === 'pkg-core');
  const other = GRAPH.edges.find((e) => e !== dep && e.target === 'pkg-core');
  if (!dep) throw new Error('fixture edge missing');

  it('at 12 links or fewer every edge of the selected node keeps its label', () => {
    expect(edgeLabelText(dep, 'pkg-core', { links: EDGE_LABEL_MAX, hovered: null })).toBe(
      'Used by',
    );
    expect(edgeLabelText(dep, 'pkg-core', { links: 3, hovered: other ?? null })).toBe('Used by');
  });

  it('above 12 links only the hovered edge is labelled', () => {
    const crowd = { links: EDGE_LABEL_MAX + 1, hovered: null };
    expect(edgeLabelText(dep, 'pkg-core', crowd)).toBe(EDGE_LABEL_HIDDEN);
    expect(edgeLabelText(dep, 'pkg-core', { ...crowd, hovered: dep })).toBe('Used by');
    if (other)
      expect(edgeLabelText(dep, 'pkg-core', { ...crowd, hovered: other })).toBe(EDGE_LABEL_HIDDEN);
  });
});

describe('a layer slab never takes a click meant for a node (T9)', () => {
  type Hit = { distance: number };
  const hit = (distance: number): Hit => ({ distance });
  const run = (intersects: Hit[], added: Hit) =>
    sinkBehindNodes((_r, out) => {
      out.push(added as never);
    })({} as never, intersects as never);

  it('sorts a nearer slab hit behind a farther node hit', () => {
    const intersects = [hit(9)];
    run(intersects, hit(2));
    intersects.sort((a, b) => a.distance - b.distance);
    expect(intersects.map((h) => h.distance)).toEqual([9, 2 + SLAB_HIT_PENALTY]);
  });

  it('only moves the hits the slab added, and the slab still wins when alone', () => {
    const intersects = [hit(5)];
    run(intersects, hit(1));
    expect(intersects[0]?.distance).toBe(5);
    expect(intersects[1]?.distance).toBe(1 + SLAB_HIT_PENALTY);
  });
});

describe('colour application: GuideApp computes, Scene3D applies (G1 ruling)', () => {
  const fake = () => ({ color: { set: vi.fn() } });

  it('recolor sets every shared material from the given colours, creating nothing', () => {
    const entries: { key: MaterialKey; material: ReturnType<typeof fake> }[] = [
      { key: { role: 'node', paint: byId('researcher'), state: 'normal' }, material: fake() },
      { key: { role: 'node', paint: byId('pkg-core'), state: 'dim' }, material: fake() },
      { key: { role: 'edge', state: 'focus' }, material: fake() },
      { key: { role: 'ring' }, material: fake() },
    ];
    recolor(entries, COLORS);
    for (const { key, material } of entries) {
      expect(material.color.set).toHaveBeenCalledTimes(1);
      expect(material.color.set).toHaveBeenCalledWith(materialColor(key, COLORS));
    }
    expect(materialColor({ role: 'ring' }, COLORS)).toBe(COLORS.edgeFocus);
  });

  it('a theme flip changes the colours in place', () => {
    const light: SceneColors = { ...COLORS, background: '#fafaf7', edge: '#d0d0cc' };
    const m = fake();
    recolor([{ key: { role: 'edge', state: 'dim' }, material: m }], light);
    expect(m.color.set).toHaveBeenCalledWith(dim('#d0d0cc', '#fafaf7', 0.85));
  });
});

describe('Disposer (unmount bookkeeping)', () => {
  it('disposes every resource once, in reverse order, and is idempotent', () => {
    const order: string[] = [];
    const d = new Disposer();
    const a = d.add({ dispose: vi.fn(() => order.push('a')) });
    const b = d.add({ dispose: vi.fn(() => order.push('b')) });
    d.defer(() => order.push('c'));
    expect(d.size).toBe(3);
    d.dispose();
    d.dispose();
    expect(order).toEqual(['c', 'b', 'a']);
    expect(a.dispose).toHaveBeenCalledTimes(1);
    expect(b.dispose).toHaveBeenCalledTimes(1);
    expect(d.disposed).toBe(true);
    expect(d.size).toBe(0);
  });

  it('removes the listeners it added', () => {
    const target = new EventTarget();
    const fn = vi.fn();
    const d = new Disposer();
    d.listen(target, 'ping', fn, { capture: true });
    target.dispatchEvent(new Event('ping'));
    d.dispose();
    target.dispatchEvent(new Event('ping'));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('a resource added after dispose is released at once (late async load)', () => {
    const d = new Disposer();
    d.dispose();
    const late = d.add({ dispose: vi.fn() });
    expect(late.dispose).toHaveBeenCalledTimes(1);
  });
});

describe('render loop and camera helpers', () => {
  it('animates only when visible, on screen and either recently used, flying or rotating', () => {
    const base = { hidden: false, offscreen: false, idle: false, flying: false, rotating: false };
    expect(shouldAnimate(base)).toBe(true);
    expect(shouldAnimate({ ...base, hidden: true })).toBe(false);
    expect(shouldAnimate({ ...base, offscreen: true })).toBe(false);
    expect(shouldAnimate({ ...base, idle: true })).toBe(false);
    expect(shouldAnimate({ ...base, idle: true, flying: true })).toBe(true);
    expect(shouldAnimate({ ...base, idle: true, rotating: true })).toBe(true);
    expect(shouldAnimate({ ...base, hidden: true, flying: true })).toBe(false);
  });

  it('zoomBy moves the camera along its view ray toward the target', () => {
    const target = { x: 0, y: 0, z: 0 };
    expect(zoomedPosition({ x: 0, y: 0, z: 100 }, target, 2)).toEqual({ x: 0, y: 0, z: 50 });
    expect(zoomedPosition({ x: 0, y: 30, z: 40 }, target, 0.5)).toEqual({ x: 0, y: 60, z: 80 });
  });

  it('zoomBy never passes through the target', () => {
    const p = zoomedPosition({ x: 0, y: 0, z: 30 }, { x: 0, y: 0, z: 0 }, 100);
    expect(p.z).toBeGreaterThan(0);
    expect(Math.hypot(p.x, p.y, p.z)).toBeCloseTo(20);
  });
});

describe('scaleLineThreshold (edge hover, three 0.187.0 Line.raycast)', () => {
  const line = { scale: { x: 2, y: 2, z: 11 } }; // mean scale 5
  const raycasterWith = (threshold: number) =>
    ({ params: { Line: { threshold } } }) as unknown as Parameters<
      ReturnType<typeof scaleLineThreshold>
    >[0];

  it('hands the base raycast the threshold times the mean scale, then restores it', () => {
    const seen: number[] = [];
    const rc = raycasterWith(2);
    scaleLineThreshold(line, (r) => {
      seen.push(r.params.Line?.threshold ?? -1);
    })(rc, []);
    expect(seen).toEqual([10]);
    expect(rc.params.Line?.threshold).toBe(2);
  });

  it('restores the threshold even when the base raycast throws', () => {
    const rc = raycasterWith(2);
    const boom = scaleLineThreshold(line, () => {
      throw new Error('raycast failed');
    });
    expect(() => boom(rc, [])).toThrow('raycast failed');
    expect(rc.params.Line?.threshold).toBe(2);
  });
});
