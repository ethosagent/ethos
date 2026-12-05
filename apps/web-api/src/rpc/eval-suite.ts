import { os } from './context';

// Thin RPC shells for the read-only eval suite views (plan 02 Task G1).
// EvalSuiteService borrows the store reader and closes it per call.

export const evalSuiteRouter = {
  list: os.evalSuite.list.handler(({ context }) => context.evalSuite.list()),

  trend: os.evalSuite.trend.handler(({ input, context }) =>
    context.evalSuite.trend({
      suiteId: input.suiteId,
      ...(input.last !== undefined ? { last: input.last } : {}),
    }),
  ),

  getRun: os.evalSuite.getRun.handler(({ input, context }) =>
    context.evalSuite.getRun({ runId: input.runId }),
  ),

  compare: os.evalSuite.compare.handler(({ input, context }) =>
    context.evalSuite.compare({ runA: input.runA, runB: input.runB }),
  ),
};
