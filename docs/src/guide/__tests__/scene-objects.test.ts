import { describe, expect, it, vi } from 'vitest';
import {
  bridgeWidth,
  Disposer,
  EDGE_LABEL_MAX,
  edgeClass,
  edgeColor,
  edgeLabelText,
  edgeState,
  edgeTint,
  GEOMETRY_BUDGET,
  labelState,
  type MaterialKey,
  materialColor,
  meshScale,
  nodeColor,
  nodeState,
  paintKey,
  REST_FADE,
  recolor,
  SHAPES,
  scaleLineThreshold,
  shapeOf,
  shouldAnimate,
  zoomedPosition,
} from '../../components/Guide/scene-objects';
import { KIND_STYLE, NODE_KINDS, type SectionId } from '../kinds';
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
  root: '#e8e8e6',
  sections: {
    start: '#d4b26a',
    personality: '#e38c66',
    loop: '#74a8de',
    models: '#5cbcae',
    channels: '#9cc06a',
    safety: '#e97a8d',
    architecture: '#ab97d9',
  },
};

const byId = (id: string) => {
  const n = NODES.find((x) => x.id === id);
  if (!n) throw new Error(`fixture has no ${id}`);
  return n;
};
const edgeOf = (s: string, t: string) => {
  const e = GRAPH.edges.find((x) => x.source === s && x.target === t);
  if (!e) throw new Error(`fixture has no ${s} -> ${t}`);
  return e;
};
const sectionOf = (id: string): SectionId | undefined => byId(id).section;

describe('mesh mapping (CP-2, plan D8: the mesh wears the section colour, like the badge)', () => {
  it('every kind draws the KIND_STYLE shape', () => {
    for (const kind of NODE_KINDS) expect(shapeOf({ kind })).toBe(KIND_STYLE[kind].shape);
  });

  it('mesh scale is spatial.nodeRadius, the radius the layout collides on (G1 B4)', () => {
    for (const n of NODES) expect(meshScale(n)).toBe(nodeRadius(n));
  });

  it('a concept and a hub paint with their section; the root with the neutral tone', () => {
    expect(paintKey(byId('tools'))).toBe('section:models');
    expect(nodeColor(byId('tools'), 'normal', COLORS)).toBe(COLORS.sections.models);
    expect(nodeColor(byId('section-loop'), 'normal', COLORS)).toBe(COLORS.sections.loop);
    expect(paintKey(byId('overview'))).toBe('root');
    expect(nodeColor(byId('overview'), 'normal', COLORS)).toBe(COLORS.root);
  });

  it('a dim node is blended 85% toward the background, not hidden (CP-7)', () => {
    expect(nodeColor(byId('memory'), 'dim', COLORS)).toBe(
      dim(COLORS.sections.loop, COLORS.background, 0.85),
    );
  });

  it('shares geometry: one per shape plus the line, the rod and the ring, within the budget', () => {
    expect(new Set(SHAPES).size).toBe(SHAPES.length);
    expect(new Set(NODE_KINDS.map((k) => KIND_STYLE[k].shape))).toEqual(new Set(SHAPES));
    expect(SHAPES.length + 3).toBeLessThanOrEqual(GEOMETRY_BUDGET);
  });
});

describe('edge classes (plan D8: bridges on, cross-section concept links hidden at rest)', () => {
  it('classifies connects as bridge, part-of as member, relates by section', () => {
    expect(edgeClass(edgeOf('section-loop', 'section-models'), sectionOf)).toBe('bridge');
    expect(edgeClass(edgeOf('memory', 'section-loop'), sectionOf)).toBe('member');
    expect(edgeClass(edgeOf('agent-loop', 'memory'), sectionOf)).toBe('link');
    expect(edgeClass(edgeOf('agent-loop', 'tools'), sectionOf)).toBe('cross');
  });

  it('tints a member edge with its section; every other edge is neutral', () => {
    expect(edgeTint(edgeOf('memory', 'section-loop'), sectionOf)).toBe('loop');
    expect(edgeTint(edgeOf('section-models', 'overview'), sectionOf)).toBe('models');
    expect(edgeTint(edgeOf('agent-loop', 'memory'), sectionOf)).toBeNull();
    expect(edgeTint(edgeOf('section-loop', 'section-models'), sectionOf)).toBeNull();
  });

  it('a resting member or link edge is faded toward the background; a bridge is not', () => {
    expect(edgeColor('normal', 'member', 'loop', COLORS)).toBe(
      dim(COLORS.sections.loop, COLORS.background, REST_FADE),
    );
    expect(edgeColor('normal', 'link', null, COLORS)).toBe(
      dim(COLORS.edgeFocus, COLORS.background, REST_FADE),
    );
    expect(edgeColor('normal', 'bridge', null, COLORS)).toBe(COLORS.edgeFocus);
    expect(edgeColor('focus', 'bridge', null, COLORS)).toBe(COLORS.label);
    expect(edgeColor('focus', 'member', 'loop', COLORS)).toBe(COLORS.sections.loop);
  });

  it('a bridge rod is thicker for more concept links, and capped', () => {
    expect(bridgeWidth(2)).toBeGreaterThan(bridgeWidth(1));
    expect(bridgeWidth(40)).toBe(bridgeWidth(4));
  });
});

describe('focus, dim and labels follow focusSet (CP-7, NV-3, PF-1)', () => {
  const none = focusSet(GRAPH, null, 1);
  const selected = focusSet(GRAPH, 'section-loop', 1);

  it('node state comes from focusSet', () => {
    expect(nodeState('section-loop', selected)).toBe('normal');
    expect(nodeState('memory', selected)).toBe('normal');
    expect(nodeState('tools', selected)).toBe('dim');
    for (const n of NODES) expect(nodeState(n.id, none)).toBe('normal');
  });

  it('at rest: every edge is normal except a cross-section concept link, which is hidden', () => {
    for (const e of GRAPH.edges) {
      const cls = edgeClass(e, sectionOf);
      expect(edgeState(e, none, cls)).toBe(cls === 'cross' ? 'hidden' : 'normal');
    }
  });

  it('a cross-section link shows (as focus) once one of its ends is focused', () => {
    const cross = edgeOf('agent-loop', 'tools');
    expect(edgeState(cross, focusSet(GRAPH, 'tools', 1), 'cross')).toBe('focus');
    expect(edgeState(cross, selected, 'cross')).toBe('hidden');
  });

  it('while selecting: edges touching the focus are focus; the others dim', () => {
    for (const e of GRAPH.edges) {
      const cls = edgeClass(e, sectionOf);
      const touches = e.source === 'section-loop' || e.target === 'section-loop';
      expect(edgeState(e, selected, cls)).toBe(
        touches ? 'focus' : cls === 'cross' ? 'hidden' : 'dim',
      );
    }
  });

  it('labels: hubs and the root always on; a concept only when hovered, focused or a neighbour', () => {
    expect(labelState(byId('section-loop'), none, null)).toBe('normal');
    expect(labelState(byId('overview'), none, null)).toBe('normal');
    expect(labelState(byId('tools'), none, null)).toBe('hidden');
    expect(labelState(byId('tools'), none, 'tools')).toBe('focus');
    // Selecting a section labels its members.
    expect(labelState(byId('memory'), selected, null)).toBe('normal');
    expect(labelState(byId('section-loop'), selected, null)).toBe('focus');
    expect(labelState(byId('tools'), selected, null)).toBe('hidden');
    // A dim hub keeps a muted label so the ring stays readable.
    expect(labelState(byId('section-models'), focusSet(GRAPH, 'memory', 1), null)).toBe('dim');
  });
});

describe('edge labels (G1 ruling, CP-7)', () => {
  const member = edgeOf('memory', 'section-loop');
  const bridge = edgeOf('section-loop', 'section-models');

  it('is direction-aware relative to the selected node', () => {
    expect(edgeLabelText(member, 'memory')).toBe('Part of');
    expect(edgeLabelText(member, 'section-loop')).toBe('Contains');
    expect(edgeLabelText(edgeOf('agent-loop', 'tools'), 'tools')).toBe('Related');
  });

  it('is hidden with no selection or on an edge that does not touch it', () => {
    expect(edgeLabelText(member, null)).toBe(null);
    expect(edgeLabelText(member, 'tools')).toBe(null);
  });

  it('a bridge says how many concept links it stands for, hovered or on the open hub', () => {
    expect(edgeLabelText(bridge, null, { links: 0, hovered: bridge })).toBe(
      'Connected · 1 concept link',
    );
    expect(edgeLabelText({ ...bridge, weight: 3 }, 'section-models')).toBe(
      'Connected · 3 concept links',
    );
    expect(edgeLabelText({ ...bridge, weight: 3 }, null, { links: 0, hovered: null })).toBe(null);
  });

  it('above 12 links on the selected node, only the hovered edge is labelled (T9)', () => {
    const crowd = { links: EDGE_LABEL_MAX + 1, hovered: null };
    expect(edgeLabelText(member, 'memory', crowd)).toBe(null);
    expect(edgeLabelText(member, 'memory', { ...crowd, hovered: member })).toBe('Part of');
    expect(edgeLabelText(member, 'memory', { links: EDGE_LABEL_MAX, hovered: null })).toBe(
      'Part of',
    );
  });
});

describe('colour application: GuideApp computes, Scene3D applies (G1 ruling)', () => {
  const fake = () => ({ color: { set: vi.fn() } });

  it('recolor sets every shared material from the given colours, creating nothing', () => {
    const entries: { key: MaterialKey; material: ReturnType<typeof fake> }[] = [
      { key: { role: 'node', paint: byId('tools'), state: 'normal' }, material: fake() },
      { key: { role: 'node', paint: byId('overview'), state: 'dim' }, material: fake() },
      { key: { role: 'edge', cls: 'bridge', tint: null, state: 'focus' }, material: fake() },
      { key: { role: 'edge', cls: 'member', tint: 'loop', state: 'dim' }, material: fake() },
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
    const light: SceneColors = { ...COLORS, background: '#fafaf7', edgeFocus: '#585857' };
    const m = fake();
    recolor([{ key: { role: 'edge', cls: 'link', tint: null, state: 'dim' }, material: m }], light);
    expect(m.color.set).toHaveBeenCalledWith(dim('#585857', '#fafaf7', 0.9));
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
