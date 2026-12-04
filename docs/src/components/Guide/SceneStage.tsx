import { type ComponentType, Suspense, useState } from 'react';
import { EDGE_LABELS, type EdgeKind } from '../../guide/kinds';
import type { FocusSet } from '../../guide/neighbours';
import type { SceneHandle, SceneProps } from '../../guide/scene-api';
import type { Graph } from '../../guide/schema';
import type { GuideAction } from '../../guide/state';
import type { SceneColors } from '../../guide/theme';
import styles from './app.module.css';
import GuideLoading from './GuideLoading';

// The canvas slot. The scene is aria-hidden: NodeNav is the accessible map. It also shows the
// hovered edge's label and `why` (CP-20), because the canvas has no DOM tooltip for edges.

export interface SceneStageProps {
  SceneComponent: ComponentType<SceneProps>;
  graph: Graph;
  /** Null until the CSS tokens resolve: the loading state shows instead. */
  colors: SceneColors | null;
  focus: FocusSet;
  hovered: string | null;
  selected: string | null;
  reducedMotion: boolean;
  autoRotate: boolean;
  dispatch(action: GuideAction): void;
  onNodeClick(id: string): void;
  onReady(handle: SceneHandle): void;
  onContextLost(): void;
}

/** The hover line for an edge: both ends, the direction-aware label and the why (CP-20). */
export function edgeHoverText(
  graph: Pick<Graph, 'nodes'>,
  e: { source: string; target: string; kind: EdgeKind; why: string },
): string {
  const titleOf = (id: string) => graph.nodes.find((n) => n.id === id)?.title ?? id;
  return `${titleOf(e.source)} → ${titleOf(e.target)} · ${EDGE_LABELS[e.kind].outgoing}: ${e.why}`;
}

export default function SceneStage(props: SceneStageProps) {
  const { SceneComponent, graph, colors, dispatch } = props;
  const [edgeHover, setEdgeHover] = useState<string | null>(null);
  return (
    <>
      <div className={styles.canvas} aria-hidden="true">
        {colors ? (
          <Suspense fallback={<GuideLoading />}>
            <SceneComponent
              graph={graph}
              colors={colors}
              focus={props.focus}
              hovered={props.hovered}
              selected={props.selected}
              reducedMotion={props.reducedMotion}
              autoRotate={props.autoRotate}
              onNodeClick={props.onNodeClick}
              onNodeHover={(id) => dispatch({ type: 'hover', id })}
              onLinkClick={(e) =>
                dispatch({
                  type: 'openEdge',
                  edge: { source: e.source, target: e.target, kind: e.kind },
                })
              }
              onLinkHover={(e) => setEdgeHover(e ? edgeHoverText(graph, e) : null)}
              onBackgroundClick={() => dispatch({ type: 'close' })}
              onReady={props.onReady}
              onContextLost={props.onContextLost}
            />
          </Suspense>
        ) : (
          <GuideLoading />
        )}
      </div>
      {edgeHover ? <p className={styles.edgeHover}>{edgeHover}</p> : null}
    </>
  );
}
