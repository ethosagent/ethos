import { ORPCError } from '@orpc/server';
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

  tasks: os.evalSuite.tasks.handler(async ({ input, context }) => {
    const list = await context.evalSuite.tasks({
      suiteId: input.suiteId,
      ...(input.split !== undefined ? { split: input.split } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.search !== undefined ? { search: input.search } : {}),
    });
    if (list === null) {
      throw new ORPCError('NOT_FOUND', {
        status: 404,
        message: `eval suite "${input.suiteId}" was not found`,
      });
    }
    return list;
  }),

  task: os.evalSuite.task.handler(async ({ input, context }) => {
    const task = await context.evalSuite.task({ taskId: input.taskId });
    if (task === null) {
      throw new ORPCError('NOT_FOUND', {
        status: 404,
        message: `eval task "${input.taskId}" was not found`,
      });
    }
    return task;
  }),

  runState: os.evalSuite.runState.handler(({ context }) => context.evalSuite.runState()),

  start: os.evalSuite.start.handler(({ input, context }) => context.evalSuite.start(input)),

  importPublic: os.evalSuite.importPublic.handler(({ input, context }) =>
    context.evalSuite.importPublic(input),
  ),

  importState: os.evalSuite.importState.handler(({ context }) => context.evalSuite.importState()),

  progress: os.evalSuite.progress.handler(({ input, context }) =>
    context.evalSuite.progress({ runId: input.runId }),
  ),

  cancel: os.evalSuite.cancel.handler(({ input, context }) =>
    context.evalSuite.cancel({ runId: input.runId }),
  ),
};
