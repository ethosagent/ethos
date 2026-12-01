import { evolutionRefusalStatus } from '@ethosagent/web-contracts';
import { ORPCError } from '@orpc/server';
import { EvolutionRefusal } from '../services/evolution.service';
import { os } from './context';

// Harness evolution namespace (plan 05 Task F2). Owner cookie + CSRF only: `evolution` is not a
// SCOPE_MAP namespace, so bearer API keys get 403 (middleware/dual-auth.ts), pinned by
// __tests__/evolution.rpc.test.ts. All logic, including the kill switch, lives behind
// EvolutionService -> the wiring harness gate.

/** 404 / 409 with `data: { code, reasons }` (the 409 body in the plan's example). */
async function mapped<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof EvolutionRefusal)) throw err;
    const status = evolutionRefusalStatus[err.code];
    throw new ORPCError(status === 404 ? 'NOT_FOUND' : 'CONFLICT', {
      status,
      message: err.message,
      data: { code: err.code, reasons: err.reasons },
    });
  }
}

export const evolutionRouter = {
  status: os.evolution.status.handler(({ input, context }) =>
    mapped(() => context.evolution.status(input.personalityId)),
  ),
  tree: os.evolution.tree.handler(({ input, context }) =>
    mapped(() => context.evolution.tree(input)),
  ),
  variant: os.evolution.variant.handler(({ input, context }) =>
    mapped(() => context.evolution.variant(input.variantId)),
  ),
  diff: os.evolution.diff.handler(({ input, context }) =>
    mapped(() => context.evolution.diff(input)),
  ),
  send: os.evolution.send.handler(({ input, context }) =>
    mapped(() => context.evolution.send(input.variantId)),
  ),
  restore: os.evolution.restore.handler(({ input, context }) =>
    mapped(() =>
      context.evolution.restore({
        variantId: input.variantId,
        reason: input.reason,
        decidedBy: input.clientId,
      }),
    ),
  ),
  metrics: os.evolution.metrics.handler(({ input, context }) =>
    mapped(() => context.evolution.metrics(input.personalityId)),
  ),
};
