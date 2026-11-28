import { DESKTOP_RPC_ERRORS } from '@ethosagent/web-contracts';
import { ORPCError } from '@orpc/server';
import { DesktopApiError } from '../services/desktop.service';
import { os } from './context';

// Desktop namespace — live view and take-over of the computer-use desktop (plan 08 Task 6.3).
// Thin by construction: each procedure calls one DesktopService method. The wire codes are
// `DESKTOP_RPC_ERRORS` (packages/web-contracts/src/schema/desktop.ts), the same table the
// contract test reads: NOT_FOUND 404, CONFLICT 409 (`session_unavailable`, `lock_held`),
// PRECONDITION_FAILED 412 (`not_running`), FORBIDDEN 403. UNAUTHORIZED 401 is the auth
// middleware's, before a handler runs.
//
// Auth posture: cookie only. `desktop` is deliberately ABSENT from `dual-auth.ts`'s `SCOPE_MAP`, so
// a bearer API key is refused for the whole namespace (an API key has no business driving a mouse),
// pinned by __tests__/routes/desktop-rpc.test.ts. `desktop.stop` is a POST, so CSRF applies to it
// like every other cookie-authenticated mutation (`csrfMiddleware` on `/rpc/*`).

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DesktopApiError) {
      const wire = DESKTOP_RPC_ERRORS[err.kind];
      const reason = 'reason' in wire ? { data: { reason: wire.reason } } : {};
      throw new ORPCError(wire.code, { status: wire.status, message: err.message, ...reason });
    }
    throw err;
  }
}

export const desktopRouter = {
  status: os.desktop.status.handler(({ input, context }) =>
    run(() => context.desktop.status(input.sessionId)),
  ),
  takeover: os.desktop.takeover.handler(({ input, context }) =>
    run(() => context.desktop.takeover(input.sessionId, input.viewerId)),
  ),
  handback: os.desktop.handback.handler(({ input, context }) =>
    run(() => context.desktop.handback(input.sessionId, input.viewerId)),
  ),
  stop: os.desktop.stop.handler(({ input, context }) =>
    run(() => context.desktop.stop(input.sessionId)),
  ),
  steps: os.desktop.steps.handler(({ input, context }) => run(() => context.desktop.steps(input))),
};
