import { os } from './context';

// Thin RPC shells for the eval suite views (plan 02 Task G1) and for
// starting, watching and cancelling a web run (T9b). EvalSuiteService borrows
// the store reader per call and owns the run registry.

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

  runState: os.evalSuite.runState.handler(({ context }) => context.evalSuite.runState()),

  start: os.evalSuite.start.handler(({ input, context }) => context.evalSuite.start(input)),

  progress: os.evalSuite.progress.handler(({ input, context }) =>
    context.evalSuite.progress({ runId: input.runId }),
  ),

  cancel: os.evalSuite.cancel.handler(({ input, context }) =>
    context.evalSuite.cancel({ runId: input.runId }),
  ),
};
