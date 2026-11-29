import { controlFailureNotice } from './desktop-view';

// Take over, hand back and stop (plan 08 Task 6.5). A reducer plus one runner so
// "calls desktop.takeover and disables itself while pending" is a fact about
// these functions, not about a render: the runner dispatches `start` BEFORE it
// awaits the call, and the stage disables the button for as long as `pending`
// is set. `viewerId` is the server-issued id from the lane's `hello` frame.

export type ControlOp = 'takeover' | 'handback' | 'stop';

export interface ControlState {
  /** This viewer holds the input lock (set by a successful take-over). */
  holding: boolean;
  /** The call in flight, or null. */
  pending: ControlOp | null;
  /** The last failure's sentence; cleared when the next call starts. */
  notice: string | null;
  /** `desktop.stop` succeeded. */
  stopped: boolean;
}

export const INITIAL_CONTROL_STATE: ControlState = {
  holding: false,
  pending: null,
  notice: null,
  stopped: false,
};

export type ControlAction =
  | { type: 'start'; op: ControlOp }
  | { type: 'done'; op: ControlOp }
  | { type: 'fail'; op: ControlOp; notice: string }
  /** The lane closed or the lock changed under us: this viewer no longer holds it. */
  | { type: 'released' };

export function controlReducer(state: ControlState, action: ControlAction): ControlState {
  switch (action.type) {
    case 'start':
      return { ...state, pending: action.op, notice: null };
    case 'done':
      return {
        ...state,
        pending: null,
        holding: action.op === 'takeover' ? true : action.op === 'handback' ? false : state.holding,
        stopped: action.op === 'stop' ? true : state.stopped,
      };
    case 'fail':
      return { ...state, pending: null, notice: action.notice };
    case 'released':
      return state.holding ? { ...state, holding: false } : state;
  }
}

/** The three `desktop.*` calls the stage makes; `rpc.desktop` satisfies it. */
export interface DesktopControlRpc {
  takeover(input: { sessionId: string; viewerId: string }): Promise<unknown>;
  handback(input: { sessionId: string; viewerId: string }): Promise<unknown>;
  stop(input: { sessionId: string }): Promise<unknown>;
}

export async function runControl(
  rpc: DesktopControlRpc,
  op: ControlOp,
  ids: { sessionId: string; viewerId: string | null },
  dispatch: (action: ControlAction) => void,
): Promise<void> {
  if (op !== 'stop' && ids.viewerId === null) {
    dispatch({ type: 'fail', op, notice: 'The live view is not connected yet' });
    return;
  }
  dispatch({ type: 'start', op });
  try {
    if (op === 'stop') await rpc.stop({ sessionId: ids.sessionId });
    else if (ids.viewerId !== null) {
      const input = { sessionId: ids.sessionId, viewerId: ids.viewerId };
      await (op === 'takeover' ? rpc.takeover(input) : rpc.handback(input));
    }
    dispatch({ type: 'done', op });
  } catch (err) {
    dispatch({ type: 'fail', op, notice: controlFailureNotice(err, op) });
  }
}
