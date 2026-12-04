import type { FocusSet } from './neighbours';
import type { Graph, GraphEdge } from './schema';
import type { SceneColors } from './theme';

// The contract between the DOM shell (T6a) and the lazy 3D scene (T6b).
// Types only: this file must stay free of three imports so GuideApp can import it.

/** The one imperative handle: the scene passes it to `onReady`. No ref is forwarded. */
export interface SceneHandle {
  flyTo(id: string): void;
  fit(): void;
  zoomBy(factor: number): void;
  resetLayout(): void;
}

export interface SceneProps {
  graph: Graph;
  colors: SceneColors;
  focus: FocusSet;
  hovered: string | null;
  /** The selected node: only it shows edge labels. */
  selected: string | null;
  reducedMotion: boolean;
  autoRotate: boolean;
  onNodeClick(id: string): void;
  onNodeHover(id: string | null): void;
  onLinkClick(edge: GraphEdge): void;
  onLinkHover(edge: GraphEdge | null): void;
  onBackgroundClick(): void;
  onReady(handle: SceneHandle): void;
  onContextLost(): void;
}
