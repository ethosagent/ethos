import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useReducer } from 'react';
import { rpc } from '../../rpc';
import {
  type ControlOp,
  controlReducer,
  INITIAL_CONTROL_STATE,
  runControl,
} from './desktop-actions';
import { isNoDesktop } from './desktop-view';

// `desktop.status` and the three mutating calls for one session (plan 08
// Task 6.5). Status is the one read the Desktop toggle, the stage's status bar
// and the drawer thumbnail share: a 404 means "this session has no desktop",
// which hides the toggle, so it is an answer and never retried.

export const desktopKeys = {
  status: (sessionId: string) => ['desktop', 'status', sessionId] as const,
};

export function useDesktopStatus(sessionId: string | undefined, pollMs: number | false) {
  return useQuery({
    queryKey: desktopKeys.status(sessionId ?? ''),
    queryFn: () => rpc.desktop.status({ sessionId: sessionId ?? '' }),
    enabled: sessionId !== undefined,
    refetchInterval: pollMs,
    refetchOnWindowFocus: false,
    retry: (count, err) => !isNoDesktop(err) && count < 1,
  });
}

export function useDesktopControl(sessionId: string, viewerId: string | null) {
  const queryClient = useQueryClient();
  const [state, dispatch] = useReducer(controlReducer, INITIAL_CONTROL_STATE);
  const run = useCallback(
    async (op: ControlOp): Promise<void> => {
      await runControl(rpc.desktop, op, { sessionId, viewerId }, dispatch);
      await queryClient.invalidateQueries({ queryKey: desktopKeys.status(sessionId) });
    },
    [sessionId, viewerId, queryClient],
  );
  return {
    ...state,
    takeOver: () => void run('takeover'),
    handBack: () => void run('handback'),
    stop: () => void run('stop'),
    released: () => dispatch({ type: 'released' }),
  };
}
