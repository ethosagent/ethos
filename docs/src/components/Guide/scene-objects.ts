import type * as THREE from 'three';
import type { CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import {
  EDGE_LABELS,
  isHub,
  KIND_STYLE,
  type KindShape,
  type NodeKind,
  type SectionId,
} from '../../guide/kinds';
import type { FocusSet } from '../../guide/neighbours';
import type { GraphEdge, GraphNode } from '../../guide/schema';
import { displayTitle, nodeToken, paintSection } from '../../guide/sections';
import { nodeRadius, type Vec3 } from '../../guide/spatial';
import { dim, type SceneColors } from '../../guide/theme';

// Meshes, shared materials, CSS2D labels and dispose bookkeeping for Scene3D (plan T6b, D5, D8).
// three is a type-only import here: Scene3D passes the module in after its dynamic import,
// so this file stays testable in node (scene-objects.test.ts) and out of every shared chunk.

// ---------------------------------------------------------------------------------------
// Pure mapping (unit-tested)

export type NodeState = 'normal' | 'dim';
export type EdgeState = 'normal' | 'focus' | 'dim' | 'hidden';
export type LabelState = 'hidden' | 'dim' | 'normal' | 'focus';

/**
 * How an edge is drawn (plan D8): `bridge` is a section-to-section `connects` edge, a thick
 * neutral rod that is always on; `member` ties a concept to its hub (or a hub to the root),
 * faint in the section colour; `link` is a `relates` edge inside one section, faint; `cross` is
 * a `relates` edge between sections, hidden until one of its ends is focused, so the overview
 * shows the section bridges and not the concept-level tangle.
 */
export type EdgeClass = 'bridge' | 'member' | 'link' | 'cross';

/** D5: dim = blend 85% toward the background. */
export const DIM_AMOUNT = 0.85;
/** How far a resting member or link edge is blended toward the background: present, not loud. */
export const REST_FADE = 0.6;
/** One geometry per shape, the edge line, the bridge rod and the ring. T8's smoke asserts <= 8. */
export const GEOMETRY_BUDGET = 8;
export const SHAPES: readonly KindShape[] = ['sphere', 'octahedron'];
/** Above this many links on the selected node, edge labels show on hover only (the panel lists them). */
export const EDGE_LABEL_MAX = 12;

/** A bridge rod's radius: thicker for more concept links behind it. */
export function bridgeWidth(weight: number): number {
  return 0.6 + 0.35 * Math.min(Math.max(weight, 1), 4);
}

/** Hub and root label height, in mesh-local units (times the hub radius): clear of the cluster. */
export const HUB_LABEL_LIFT = 5.5;

type Raycast = (raycaster: THREE.Raycaster, intersects: THREE.Intersection[]) => void;

/**
 * An edge line's raycast with the hover threshold scaled back up. three 0.187.0's
 * Line.raycast (src/objects/Line.js) divides `params.Line.threshold` by the mean of the line's
 * scale, and positionLink scales the unit line by its length along z only, so linkHoverPrecision(2)
 * would shrink to about 0.05 world units and no edge could be hovered (T8 smoke). Multiplying the
 * mean scale back gives a true 2 units. `base` is `Line.prototype.raycast` bound to the line.
 * The threshold is restored in `finally`: a throwing raycast must not leave it scaled for the
 * next object the raycaster tests.
 */
export function scaleLineThreshold(
  line: { scale: { x: number; y: number; z: number } },
  base: Raycast,
): Raycast {
  return (raycaster, hits) => {
    const params = raycaster.params.Line;
    const threshold = params.threshold;
    params.threshold = threshold * ((line.scale.x + line.scale.y + line.scale.z) / 3);
    try {
      base(raycaster, hits);
    } finally {
      params.threshold = threshold;
    }
  };
}

type Paint = { kind: NodeKind; section?: SectionId | undefined };

export function shapeOf(node: { kind: NodeKind }): KindShape {
  return KIND_STYLE[node.kind].shape;
}

/** The mesh is a unit shape scaled by the radius the layout collides on (G1 B4). */
export function meshScale(node: { kind: NodeKind }): number {
  return nodeRadius(node);
}

/** The shared-material key of a node's colour group (see `paintSection`). */
export function paintKey(node: Paint): string {
  const section = paintSection(node);
  return section === 'root' ? 'root' : `section:${section}`;
}

function paintColor(node: Paint, colors: SceneColors): string {
  const section = paintSection(node);
  return section === 'root' ? colors.root : colors.sections[section];
}

export function nodeColor(node: Paint, state: NodeState, colors: SceneColors): string {
  const base = paintColor(node, colors);
  return state === 'dim' ? dim(base, colors.background, DIM_AMOUNT) : base;
}

/** Which class an edge draws as. `sectionOf` maps a node id to its section. */
export function edgeClass(
  edge: Pick<GraphEdge, 'source' | 'target' | 'kind'>,
  sectionOf: (id: string) => SectionId | undefined,
): EdgeClass {
  if (edge.kind === 'connects') return 'bridge';
  if (edge.kind === 'part-of') return 'member';
  return sectionOf(edge.source) === sectionOf(edge.target) ? 'link' : 'cross';
}

/** The section colour a member edge is tinted with; null for a neutral edge. */
export function edgeTint(
  edge: Pick<GraphEdge, 'source' | 'kind'>,
  sectionOf: (id: string) => SectionId | undefined,
): SectionId | null {
  return edge.kind === 'part-of' ? (sectionOf(edge.source) ?? null) : null;
}

export function edgeColor(
  state: EdgeState,
  cls: EdgeClass,
  tint: SectionId | null,
  colors: SceneColors,
): string {
  const bg = colors.background;
  if (cls === 'bridge') {
    if (state === 'focus') return colors.label;
    return state === 'dim' ? dim(colors.edgeFocus, bg, 0.75) : colors.edgeFocus;
  }
  const base = tint === null ? colors.edgeFocus : colors.sections[tint];
  if (state === 'focus') return base;
  return dim(base, bg, state === 'dim' ? 0.9 : REST_FADE);
}

export function nodeState(id: string, focus: FocusSet): NodeState {
  return focus.dim.has(id) ? 'dim' : 'normal';
}

/**
 * An edge from a focus node to a non-dim node is focus; while anything is focused, the rest dim.
 * A cross-section concept link is hidden unless it is focus.
 */
export function edgeState(
  edge: Pick<GraphEdge, 'source' | 'target'>,
  f: FocusSet,
  cls: EdgeClass = 'link',
): EdgeState {
  const { source: s, target: t } = edge;
  if ((f.focus.has(s) && !f.dim.has(t)) || (f.focus.has(t) && !f.dim.has(s))) return 'focus';
  if (cls === 'cross') return 'hidden';
  if (f.dim.has(s) || f.dim.has(t) || f.focus.size > 0) return 'dim';
  return 'normal';
}

/**
 * Labels (plan D8): the root and the section hubs always show theirs, larger; a concept shows
 * its label only when hovered, focused or a neighbour of the focus (so selecting a section
 * labels its members).
 */
export function labelState(
  node: Pick<GraphNode, 'id' | 'kind'>,
  f: FocusSet,
  hovered: string | null,
): LabelState {
  if (node.id === hovered || f.focus.has(node.id)) return 'focus';
  if (isHub(node.kind)) return f.dim.has(node.id) ? 'dim' : 'normal';
  return f.neighbour.has(node.id) ? 'normal' : 'hidden';
}

/** Direction-aware label for an edge of the selected node, or a hovered bridge; null hides it. */
export function edgeLabelText(
  edge: GraphEdge,
  selected: string | null,
  /** Links on the selected node and the edge under the pointer; omitted means few links. */
  crowd: { links: number; hovered: GraphEdge | null } = { links: 0, hovered: null },
): string | null {
  // A bridge says how many concept links it stands for, on hover or when a hub it joins is open.
  const onSelected = edge.source === selected || edge.target === selected;
  if (edge.kind === 'connects' && (crowd.hovered === edge || onSelected)) {
    const n = edge.weight ?? 1;
    return `Connected · ${n} concept ${n === 1 ? 'link' : 'links'}`;
  }
  if (selected === null) return null;
  if (crowd.links > EDGE_LABEL_MAX && crowd.hovered !== edge) return null;
  if (edge.source === selected) return EDGE_LABELS[edge.kind].outgoing;
  if (edge.target === selected) return EDGE_LABELS[edge.kind].incoming;
  return null;
}

export type MaterialKey =
  | { role: 'node'; paint: Paint; state: NodeState }
  | { role: 'edge'; cls: EdgeClass; tint: SectionId | null; state: EdgeState }
  | { role: 'ring' };

export function materialColor(key: MaterialKey, colors: SceneColors): string {
  if (key.role === 'node') return nodeColor(key.paint, key.state, colors);
  if (key.role === 'edge') return edgeColor(key.state, key.cls, key.tint, colors);
  return colors.edgeFocus;
}

/** Theme flip: update every shared material in place. Nothing is created. */
export function recolor(
  entries: Iterable<{ key: MaterialKey; material: { color: { set(value: string): unknown } } }>,
  colors: SceneColors,
): void {
  for (const { key, material } of entries) material.color.set(materialColor(key, colors));
}

/** D5 Performance: the loop runs only when it can be seen and something can move. */
export function shouldAnimate(s: {
  hidden: boolean;
  offscreen: boolean;
  idle: boolean;
  flying: boolean;
  rotating: boolean;
}): boolean {
  if (s.hidden || s.offscreen) return false;
  return !s.idle || s.flying || s.rotating;
}

export const MIN_ZOOM_DISTANCE = 20;

/** Camera position after zooming by `factor` (>1 in) along the ray to `target`. */
export function zoomedPosition(camera: Vec3, target: Vec3, factor: number): Vec3 {
  const d = { x: camera.x - target.x, y: camera.y - target.y, z: camera.z - target.z };
  const len = Math.hypot(d.x, d.y, d.z);
  if (len < 1e-9 || factor <= 0) return { ...camera };
  const k = Math.max(len / factor, MIN_ZOOM_DISTANCE) / len;
  return { x: target.x + d.x * k, y: target.y + d.y * k, z: target.z + d.z * k };
}

interface Disposable {
  dispose(): void;
}

/** Unmount bookkeeping: everything Scene3D creates or listens to is released once, LIFO. */
export class Disposer {
  private readonly items: (() => void)[] = [];
  private done = false;

  get size(): number {
    return this.items.length;
  }

  get disposed(): boolean {
    return this.done;
  }

  add<T extends Disposable>(item: T): T {
    this.defer(() => item.dispose());
    return item;
  }

  defer(fn: () => void): void {
    if (this.done) fn();
    else this.items.push(fn);
  }

  listen(
    target: EventTarget,
    type: string,
    fn: (e: Event) => void,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(type, fn, options);
    this.defer(() => target.removeEventListener(type, fn, options));
  }

  dispose(): void {
    if (this.done) return;
    this.done = true;
    for (const fn of this.items.splice(0).reverse()) fn();
  }
}

// ---------------------------------------------------------------------------------------
// three objects (exercised by the T8 smoke; jsdom has no WebGL)

/** Only the classes used here: Scene3D destructures them from `await import('three')`. */
export type ThreeLib = Pick<
  typeof THREE,
  | 'BufferGeometry'
  | 'CylinderGeometry'
  | 'DoubleSide'
  | 'Float32BufferAttribute'
  | 'Group'
  | 'Line'
  | 'LineBasicMaterial'
  | 'Mesh'
  | 'MeshBasicMaterial'
  | 'MeshLambertMaterial'
  | 'OctahedronGeometry'
  | 'Quaternion'
  | 'RingGeometry'
  | 'SphereGeometry'
  | 'Vector3'
>;
type CSS2DObjectCtor = typeof CSS2DObject;

export interface SceneClassNames {
  label: string;
  edgeLabel: string;
}

interface NodeEntry {
  node: GraphNode;
  mesh: THREE.Mesh;
  label: CSS2DObject;
  /** Shared materials by state, resolved on first use, so a repaint builds no key strings. */
  mats: Partial<Record<NodeState, THREE.MeshLambertMaterial>>;
}

interface LinkEntry {
  edge: GraphEdge;
  cls: EdgeClass;
  tint: SectionId | null;
  group: THREE.Group;
  /** A line, or a mesh rod for a bridge. */
  body: THREE.Line | THREE.Mesh;
  width: number;
  label: CSS2DObject;
  /** Shared materials by state, resolved on first use. */
  mats: Partial<Record<Exclude<EdgeState, 'hidden'>, THREE.Material>>;
}

export interface SceneObjects {
  nodeObject(id: string): THREE.Object3D | undefined;
  linkObject(index: number): THREE.Object3D | undefined;
  /** linkPositionUpdate: place the shared unit line or rod and the edge label between two nodes. */
  positionLink(index: number, start: Vec3, end: Vec3): void;
  applyColors(colors: SceneColors): void;
  applyState(focus: FocusSet, hovered: string | null, selected: string | null): void;
  /** The edge under the pointer: a bridge shows its label, and so does a crowded node's edge. */
  setHoveredEdge(edge: GraphEdge | null): void;
  readonly geometryCount: number;
  dispose(): void;
}

function shapeGeometry(three: ThreeLib, shape: KindShape): THREE.BufferGeometry {
  // Unit shapes (bounding radius about 1): the mesh scale is the node radius.
  switch (shape) {
    case 'sphere':
      return new three.SphereGeometry(1, 16, 12);
    case 'octahedron':
      return new three.OctahedronGeometry(1.25);
  }
}

export function createSceneObjects(
  three: ThreeLib,
  Label: CSS2DObjectCtor,
  doc: Document,
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  colors: SceneColors,
  classes: SceneClassNames,
): SceneObjects {
  const geometries = new Map<KindShape, THREE.BufferGeometry>();
  for (const shape of SHAPES) geometries.set(shape, shapeGeometry(three, shape));
  const lineGeometry = new three.BufferGeometry();
  lineGeometry.setAttribute('position', new three.Float32BufferAttribute([0, 0, 0, 0, 0, 1], 3));
  // A unit rod from z=0 to z=1, so it is placed exactly like the unit line.
  const rodGeometry = new three.CylinderGeometry(1, 1, 1, 8, 1, true);
  rodGeometry.rotateX(Math.PI / 2);
  rodGeometry.translate(0, 0, 0.5);
  const ringGeometry = new three.RingGeometry(1.35, 1.5, 40);

  const materials: { key: MaterialKey; material: THREE.Material & { color: THREE.Color } }[] = [];
  const nodeMaterials = new Map<string, THREE.MeshLambertMaterial>();
  const nodeMaterial = (paint: Paint, state: NodeState): THREE.MeshLambertMaterial => {
    const id = `${paintKey(paint)}|${state}`;
    let m = nodeMaterials.get(id);
    if (!m) {
      const key: MaterialKey = { role: 'node', paint, state };
      m = new three.MeshLambertMaterial({ color: materialColor(key, colors) });
      nodeMaterials.set(id, m);
      materials.push({ key, material: m });
    }
    return m;
  };
  const lineMaterials = new Map<string, THREE.LineBasicMaterial>();
  const rodMaterials = new Map<string, THREE.MeshBasicMaterial>();
  const edgeMaterial = (cls: EdgeClass, tint: SectionId | null, state: EdgeState) => {
    const id = `${cls}|${tint ?? '-'}|${state}`;
    const key: MaterialKey = { role: 'edge', cls, tint, state };
    if (cls === 'bridge') {
      let m = rodMaterials.get(id);
      if (!m) {
        m = new three.MeshBasicMaterial({ color: materialColor(key, colors) });
        rodMaterials.set(id, m);
        materials.push({ key, material: m });
      }
      return m;
    }
    let m = lineMaterials.get(id);
    if (!m) {
      m = new three.LineBasicMaterial({ color: materialColor(key, colors) });
      lineMaterials.set(id, m);
      materials.push({ key, material: m });
    }
    return m;
  };
  const ringMaterial = new three.MeshBasicMaterial({
    color: materialColor({ role: 'ring' }, colors),
    side: three.DoubleSide,
  });
  materials.push({ key: { role: 'ring' }, material: ringMaterial });

  const element = (className: string, text: string): HTMLElement => {
    const el = doc.createElement('div');
    el.className = className;
    el.textContent = text;
    return el;
  };

  const nodeEntries = new Map<string, NodeEntry>();
  for (const node of nodes) {
    const geometry = geometries.get(shapeOf(node));
    if (!geometry) continue;
    const normal = nodeMaterial(node, 'normal');
    const mesh = new three.Mesh(geometry, normal);
    mesh.scale.setScalar(meshScale(node));
    const el = element(classes.label, displayTitle(node));
    el.dataset.kind = node.kind;
    // A hub label is written in its section colour; CSS reads it as --label-color.
    el.style.setProperty('--label-color', `var(${nodeToken(node)})`);
    const label = new Label(el);
    // A hub's label sits above its whole cluster, so members never cover it.
    label.position.set(0, isHub(node.kind) ? HUB_LABEL_LIFT : 1.4, 0);
    label.center.set(0.5, 1);
    label.visible = false;
    mesh.add(label);
    nodeEntries.set(node.id, { node, mesh, label, mats: { normal } });
  }

  const sectionOf = (id: string) => nodeEntries.get(id)?.node.section;
  const linkEntries = edges.map((edge): LinkEntry => {
    const group = new three.Group();
    const cls = edgeClass(edge, sectionOf);
    const tint = edgeTint(edge, sectionOf);
    const normal = edgeMaterial(cls, tint, 'normal');
    let body: THREE.Line | THREE.Mesh;
    if (cls === 'bridge') {
      body = new three.Mesh(rodGeometry, normal);
    } else {
      const line = new three.Line(lineGeometry, normal);
      // See scaleLineThreshold for why the edge's hover threshold is rescaled.
      line.raycast = scaleLineThreshold(line, (raycaster, hits) =>
        three.Line.prototype.raycast.call(line, raycaster, hits),
      );
      body = line;
    }
    const label = new Label(element(classes.edgeLabel, ''));
    label.visible = false;
    group.add(body, label);
    return {
      edge,
      cls,
      tint,
      group,
      body,
      width: bridgeWidth(edge.weight ?? 1),
      label,
      mats: { normal },
    };
  });

  // Hover and selection rings: one object each, re-parented, turned to face the camera.
  const tmp = new three.Quaternion();
  const makeRing = (): THREE.Mesh => {
    const ring = new three.Mesh(ringGeometry, ringMaterial);
    ring.raycast = () => {};
    ring.onBeforeRender = (_r, _s, camera) => {
      ring.parent?.getWorldQuaternion(tmp);
      ring.quaternion.copy(tmp.invert().multiply(camera.quaternion));
      ring.updateMatrixWorld();
    };
    return ring;
  };
  const hoverRing = makeRing();
  const selectRing = makeRing();
  const placeRing = (ring: THREE.Mesh, id: string | null) => {
    const parent = id === null ? undefined : nodeEntries.get(id)?.mesh;
    if (parent === undefined) ring.removeFromParent();
    else if (ring.parent !== parent) parent.add(ring);
  };

  const unit = new three.Vector3(0, 0, 0);
  let selectedId: string | null = null;
  /** Links on the selected node; recounted only when the selection changes, not on every hover. */
  let selectedLinks = 0;
  let hoveredEdge: GraphEdge | null = null;
  const paintEdgeLabels = () => {
    for (const { edge, body, label } of linkEntries) {
      const text = body.visible
        ? edgeLabelText(edge, selectedId, { links: selectedLinks, hovered: hoveredEdge })
        : null;
      label.visible = text !== null;
      if (text !== null && label.element.textContent !== text) {
        label.element.textContent = text;
      }
    }
  };
  return {
    nodeObject: (id) => nodeEntries.get(id)?.mesh,
    linkObject: (index) => linkEntries[index]?.group,
    positionLink(index, start, end) {
      const entry = linkEntries[index];
      if (!entry) return;
      const { body, label, cls, width } = entry;
      body.position.set(start.x, start.y, start.z);
      unit.set(end.x, end.y, end.z);
      const length = Math.max(body.position.distanceTo(unit), 1e-3);
      body.lookAt(unit);
      if (cls === 'bridge') body.scale.set(width, width, length);
      else body.scale.set(1, 1, length);
      label.position.set((start.x + end.x) / 2, (start.y + end.y) / 2, (start.z + end.z) / 2);
    },
    applyColors(next) {
      recolor(materials, next);
    },
    applyState(focus, hovered, selected) {
      for (const entry of nodeEntries.values()) {
        const { node, mesh, label } = entry;
        const nState = nodeState(node.id, focus);
        const mat = entry.mats[nState] ?? nodeMaterial(node, nState);
        entry.mats[nState] = mat;
        if (mesh.material !== mat) mesh.material = mat;
        const state = labelState(node, focus, hovered);
        label.visible = state !== 'hidden';
        if (label.element.dataset.state !== state) label.element.dataset.state = state;
      }
      for (const entry of linkEntries) {
        const { edge, cls, tint, body } = entry;
        const state = edgeState(edge, focus, cls);
        body.visible = state !== 'hidden';
        const shown = state === 'hidden' ? 'dim' : state;
        const mat = entry.mats[shown] ?? edgeMaterial(cls, tint, shown);
        entry.mats[shown] = mat;
        if (body.material !== mat) body.material = mat;
      }
      if (selected !== selectedId) {
        selectedId = selected;
        selectedLinks =
          selected === null
            ? 0
            : linkEntries.reduce(
                (n, { edge }) => n + (edge.source === selected || edge.target === selected ? 1 : 0),
                0,
              );
      }
      paintEdgeLabels();
      placeRing(hoverRing, hovered);
      placeRing(selectRing, selected === hovered ? null : selected);
    },
    setHoveredEdge(edge) {
      if (hoveredEdge === edge) return;
      hoveredEdge = edge;
      paintEdgeLabels();
    },
    geometryCount: geometries.size + 3,
    dispose() {
      hoverRing.removeFromParent();
      selectRing.removeFromParent();
      for (const { label } of nodeEntries.values()) label.element.remove();
      for (const { label } of linkEntries) label.element.remove();
      for (const g of geometries.values()) g.dispose();
      lineGeometry.dispose();
      rodGeometry.dispose();
      ringGeometry.dispose();
      for (const { material } of materials) material.dispose();
      nodeEntries.clear();
      nodeMaterials.clear();
      lineMaterials.clear();
      rodMaterials.clear();
    },
  };
}
