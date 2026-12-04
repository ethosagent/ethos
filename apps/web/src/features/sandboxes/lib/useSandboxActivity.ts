import type { SandboxActivityEvent } from '@ethosagent/web-contracts';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { type SseConnectionState, subscribeToSandboxActivity } from '../../../sse';
import { type FollowState, followReducer, initialFollow, PANEL_MAX_EVENTS } from './activity';

export { PANEL_MAX_EVENTS };

/** Event kinds that change what `sandboxes.get` returns (state, snapshot, holder). */
const LIFECYCLE_KINDS: ReadonlySet<string> = new Set([
  'created',
  'restored',
  'hibernated',
  'destroyed',
  'lost',
]);

/** Run `fn` on the next animation frame, or on the next task where there is none (tests). */
function scheduleFrame(fn: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(fn);
    return () => cancelAnimationFrame(id);
  }
  const id = setTimeout(fn, 0);
  return () => clearTimeout(id);
}

/**
 * One workspace's live activity (`/sse/sandboxes/:key/activity`) through the follow/pause
 * buffer. The socket is shared per key (`subscribeToSandboxActivity`); unmount closes it.
 * Events are buffered and dispatched once per frame, so a burst of output is one render.
 * `onLifecycle` fires immediately for each created/restored/hibernated/destroyed/lost event.
 */
export function useSandboxActivity(
  key: string,
  onLifecycle?: () => void,
): {
  state: FollowState;
  connection: SseConnectionState;
  pause(): void;
  resume(): void;
} {
  const [state, dispatch] = useReducer(followReducer, initialFollow);
  const [connection, setConnection] = useState<SseConnectionState>('reconnecting');
  const lifecycle = useRef(onLifecycle);
  lifecycle.current = onLifecycle;
  useEffect(() => {
    if (!key) return;
    const batch: SandboxActivityEvent[] = [];
    let cancelFrame: (() => void) | null = null;
    const flush = () => {
      cancelFrame = null;
      if (batch.length > 0) dispatch({ type: 'events', events: batch.splice(0) });
    };
    const sub = subscribeToSandboxActivity(key, {
      onEvent: (e) => {
        batch.push(e);
        // A hidden tab holds animation frames; the panel keeps at most PANEL_MAX_EVENTS anyway.
        if (batch.length > 2 * PANEL_MAX_EVENTS) batch.splice(0, batch.length - PANEL_MAX_EVENTS);
        cancelFrame ??= scheduleFrame(flush);
        if (LIFECYCLE_KINDS.has(e.kind)) lifecycle.current?.();
      },
      onConnectionState: setConnection,
    });
    return () => {
      cancelFrame?.();
      batch.length = 0;
      sub.close();
    };
  }, [key]);
  const pause = useCallback(() => dispatch({ type: 'pause' }), []);
  const resume = useCallback(() => dispatch({ type: 'resume' }), []);
  return { state, connection, pause, resume };
}
