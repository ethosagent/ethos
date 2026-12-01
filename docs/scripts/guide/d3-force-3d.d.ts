// Minimal local types for the parts of d3-force-3d the layout uses (the package ships none).
declare module 'd3-force-3d' {
  export interface SimNode {
    index?: number;
    x?: number;
    y?: number;
    z?: number;
    /** A fixed position: the simulation never moves this coordinate. */
    fx?: number | null;
    fy?: number | null;
    fz?: number | null;
  }
  export interface Force {
    strength(value: number | ((n: never) => number)): this;
  }
  export interface ManyBodyForce extends Force {
    distanceMax(value: number): this;
  }
  export interface LinkForce<N, L> extends Force {
    id(fn: (n: N) => string): this;
    distance(fn: number | ((l: L) => number)): this;
    links(links: L[]): this;
  }
  export interface Simulation<N> {
    force(name: string, force: unknown): this;
    randomSource(source: () => number): this;
    stop(): this;
    tick(iterations?: number): this;
    nodes(): N[];
  }
  export function forceSimulation<N extends SimNode>(
    nodes: N[],
    numDimensions?: number,
  ): Simulation<N>;
  export function forceLink<N extends SimNode, L>(links?: L[]): LinkForce<N, L>;
  export function forceManyBody(): ManyBodyForce;
  export function forceCollide<N extends SimNode>(radius: number | ((n: N) => number)): Force;
  export function forceX(value: number | ((n: never) => number)): Force;
  export function forceY(value: number | ((n: never) => number)): Force;
  export function forceZ(value: number | ((n: never) => number)): Force;
}
