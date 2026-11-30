import type * as THREE from 'three';
import type { CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import {
  type Accent,
  EDGE_LABELS,
  KIND_STYLE,
  type KindShape,
  type NodeKind,
} from '../../guide/kinds';
import type { FocusSet } from '../../guide/neighbours';
import type { GraphEdge, GraphNode } from '../../guide/schema';
import { nodeRadius, type Vec3 } from '../../guide/spatial';
import { dim, type SceneColors } from '../../guide/theme';

// Meshes, shared materials, CSS2D labels and dispose bookkeeping for Scene3D (plan T6b, D5).
// three is a type-only import here: Scene3D passes the module in after its dynamic import,
// so this file stays testable in node (scene-objects.test.ts) and out of every shared chunk.

// ---------------------------------------------------------------------------------------
// Pure mapping (unit-tested)

export type NodeState = 'normal' | 'dim';
export type EdgeState = 'normal' | 'focus' | 'dim';
export type LabelState = 'hidden' | 'dim' | 'normal' | 'focus';

/** D5 Labels: a node of degree >= 6 always shows its label. `weight` is the degree. */
export const LABEL_DEGREE = 6;
/** D5: dim = blend 85% toward the background. */
export const DIM_AMOUNT = 0.85;
/** One geometry per shape, the edge line and the hover/selection ring. T8's smoke asserts <= 8. */
export const GEOMETRY_BUDGET = 8;
export const SHAPES: readonly KindShape[] = [
  'sphere',
  'octahedron',
  'box',
  'cylinder',
  'cone',
  'plane',
];
export const EDGE_LABEL_HIDDEN = null;
/** Above this many links on the selected node, edge labels show on hover only (the panel lists them). */
export const EDGE_LABEL_MAX = 12;
/** Added to a layer slab's hit distance so a node under the pointer always sorts first. */
export const SLAB_HIT_PENALTY = 1e6;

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

/**
 * A layer slab can sit in front of a node and take its click (T9). Hits the slab adds are pushed
 * far behind every node's, so the slab wins only when no node is under the pointer.
 */
export function sinkBehindNodes(base: Raycast): Raycast {
  return (raycaster, intersects) => {
    const before = intersects.length;
    base(raycaster, intersects);
    for (let i = before; i < intersects.length; i += 1) {
      const hit = intersects[i];
      if (hit) hit.distance += SLAB_HIT_PENALTY;
    }
  };
}

type Paint = { kind: NodeKind; accent?: Accent | undefined };

export function shapeOf(node: { kind: NodeKind }): KindShape {
  return KIND_STYLE[node.kind].shape;
}

/** The mesh is a unit shape scaled by the radius the layout collides on (G1 B4). */
export function meshScale(node: { kind: NodeKind; weight: number }): number {
  return nodeRadius(node);
}

/** Mirrors theme.nodeToken: only a personality wears its accent. */
export function paintKey(node: Paint): string {
  return node.kind === 'personality' && node.accent !== undefined
    ? `accent:${node.accent}`
    : `kind:${node.kind}`;
}

function paintColor(node: Paint, colors: SceneColors): string {
  return node.kind === 'personality' && node.accent !== undefined
    ? colors.accents[node.accent]
    : colors.kinds[node.kind];
}

export function nodeColor(node: Paint, state: NodeState, colors: SceneColors): string {
  const base = paintColor(node, colors);
  return state === 'dim' ? dim(base, colors.background, DIM_AMOUNT) : base;
}

export function edgeColor(state: EdgeState, colors: SceneColors): string {
  if (state === 'focus') return colors.edgeFocus;
  return state === 'dim' ? dim(colors.edge, colors.background, DIM_AMOUNT) : colors.edge;
}

export function nodeState(id: string, focus: FocusSet): NodeState {
  return focus.dim.has(id) ? 'dim' : 'normal';
}

/** An edge from a focus node to a non-dim node is focus; while anything is focused, the rest dim. */
export function edgeState(edge: Pick<GraphEdge, 'source' | 'target'>, f: FocusSet): EdgeState {
  const { source: s, target: t } = edge;
  if ((f.focus.has(s) && !f.dim.has(t)) || (f.focus.has(t) && !f.dim.has(s))) return 'focus';
  if (f.dim.has(s) || f.dim.has(t) || f.focus.size > 0) return 'dim';
  return 'normal';
}

/** D5 Labels: focus, neighbours, degree >= 6 and the hovered node. Tour stops are in `focus`. */
export function labelState(
  node: Pick<GraphNode, 'id' | 'weight'>,
  f: FocusSet,
  hovered: string | null,
): LabelState {
  if (node.id === hovered || f.focus.has(node.id)) return 'focus';
  if (f.neighbour.has(node.id)) return 'normal';
  if (node.weight < LABEL_DEGREE) return 'hidden';
  return f.dim.has(node.id) ? 'dim' : 'normal';
}

/** Direction-aware label for an edge of the selected node; null hides it (G1 ruling). */
export function edgeLabelText(
  edge: GraphEdge,
  selected: string | null,
  /** Links on the selected node and the edge under the pointer; omitted means few links. */
  crowd: { links: number; hovered: GraphEdge | null } = { links: 0, hovered: null },
): string | null {
  if (selected === null) return EDGE_LABEL_HIDDEN;
  if (crowd.links > EDGE_LABEL_MAX && crowd.hovered !== edge) return EDGE_LABEL_HIDDEN;
  if (edge.source === selected) return EDGE_LABELS[edge.kind].outgoing;
  if (edge.target === selected) return EDGE_LABELS[edge.kind].incoming;
  return EDGE_LABEL_HIDDEN;
}

export type MaterialKey =
  | { role: 'node'; paint: Paint; state: NodeState }
  | { role: 'edge'; state: EdgeState }
  | { role: 'ring' };

export function materialColor(key: MaterialKey, colors: SceneColors): string {
  if (key.role === 'node') return nodeColor(key.paint, key.state, colors);
  if (key.role === 'edge') return edgeColor(key.state, colors);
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
  | 'BoxGeometry'
  | 'BufferGeometry'
  | 'ConeGeometry'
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
}

interface LinkEntry {
  edge: GraphEdge;
  group: THREE.Group;
  line: THREE.Line;
  label: CSS2DObject;
}

export interface SceneObjects {
  nodeObject(id: string): THREE.Object3D | undefined;
  linkObject(index: number): THREE.Object3D | undefined;
  /** linkPositionUpdate: place the shared unit line and the edge label between two nodes. */
  positionLink(index: number, start: Vec3, end: Vec3): void;
  applyColors(colors: SceneColors): void;
  applyState(focus: FocusSet, hovered: string | null, selected: string | null): void;
  /** The edge under the pointer: the only labelled one on a node with more than 12 links. */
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
      return new three.OctahedronGeometry(1.15);
    case 'box':
      return new three.BoxGeometry(1.3, 1.3, 1.3);
    case 'cylinder':
      return new three.CylinderGeometry(0.8, 0.8, 1.5, 16);
    case 'cone':
      return new three.ConeGeometry(0.9, 1.7, 16);
    case 'plane':
      // A layer is a flat slab, so it never vanishes edge-on while orbiting.
      return new three.BoxGeometry(2, 0.2, 2);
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
  const edgeMaterial = (state: EdgeState): THREE.LineBasicMaterial => {
    const key: MaterialKey = { role: 'edge', state };
    const m = new three.LineBasicMaterial({ color: materialColor(key, colors) });
    materials.push({ key, material: m });
    return m;
  };
  const edgeMaterials: Record<EdgeState, THREE.LineBasicMaterial> = {
    normal: edgeMaterial('normal'),
    focus: edgeMaterial('focus'),
    dim: edgeMaterial('dim'),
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
    const mesh = new three.Mesh(geometry, nodeMaterial(node, 'normal'));
    if (shapeOf(node) === 'plane') {
      mesh.raycast = sinkBehindNodes(three.Mesh.prototype.raycast.bind(mesh));
    }
    mesh.scale.setScalar(meshScale(node));
    const label = new Label(element(classes.label, node.title));
    label.position.set(0, 1.4, 0);
    label.center.set(0.5, 1);
    label.visible = false;
    mesh.add(label);
    nodeEntries.set(node.id, { node, mesh, label });
  }

  const linkEntries = edges.map((edge): LinkEntry => {
    const group = new three.Group();
    const line = new three.Line(lineGeometry, edgeMaterials.normal);
    // See scaleLineThreshold for why the edge's hover threshold is rescaled.
    line.raycast = scaleLineThreshold(line, (raycaster, hits) =>
      three.Line.prototype.raycast.call(line, raycaster, hits),
    );
    const label = new Label(element(classes.edgeLabel, ''));
    label.visible = false;
    group.add(line, label);
    return { edge, group, line, label };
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
  let hoveredEdge: GraphEdge | null = null;
  const paintEdgeLabels = () => {
    const links =
      selectedId === null
        ? 0
        : linkEntries.reduce(
            (n, { edge }) => n + (edge.source === selectedId || edge.target === selectedId ? 1 : 0),
            0,
          );
    for (const { edge, label } of linkEntries) {
      const text = edgeLabelText(edge, selectedId, { links, hovered: hoveredEdge });
      label.visible = text !== EDGE_LABEL_HIDDEN;
      if (text !== EDGE_LABEL_HIDDEN && label.element.textContent !== text) {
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
      const { line, label } = entry;
      line.position.set(start.x, start.y, start.z);
      unit.set(end.x, end.y, end.z);
      const length = Math.max(line.position.distanceTo(unit), 1e-3);
      line.lookAt(unit);
      line.scale.set(1, 1, length);
      label.position.set((start.x + end.x) / 2, (start.y + end.y) / 2, (start.z + end.z) / 2);
    },
    applyColors(next) {
      recolor(materials, next);
    },
    applyState(focus, hovered, selected) {
      for (const { node, mesh, label } of nodeEntries.values()) {
        mesh.material = nodeMaterial(node, nodeState(node.id, focus));
        const state = labelState(node, focus, hovered);
        label.visible = state !== 'hidden';
        label.element.dataset.state = state;
      }
      for (const { edge, line } of linkEntries) {
        line.material = edgeMaterials[edgeState(edge, focus)];
      }
      selectedId = selected;
      paintEdgeLabels();
      placeRing(hoverRing, hovered);
      placeRing(selectRing, selected === hovered ? null : selected);
    },
    setHoveredEdge(edge) {
      if (hoveredEdge === edge) return;
      hoveredEdge = edge;
      paintEdgeLabels();
    },
    geometryCount: geometries.size + 2,
    dispose() {
      hoverRing.removeFromParent();
      selectRing.removeFromParent();
      for (const { label } of nodeEntries.values()) label.element.remove();
      for (const { label } of linkEntries) label.element.remove();
      for (const g of geometries.values()) g.dispose();
      lineGeometry.dispose();
      ringGeometry.dispose();
      for (const { material } of materials) material.dispose();
      nodeEntries.clear();
      nodeMaterials.clear();
    },
  };
}
