import { oc } from '@orpc/contract';
import {
  EvalSuiteCompareInputSchema,
  EvalSuiteCompareOutputSchema,
  EvalSuiteGetRunInputSchema,
  EvalSuiteGetRunOutputSchema,
  EvalSuiteImportInputSchema,
  EvalSuiteImportOutputSchema,
  EvalSuiteListOutputSchema,
  EvalSuiteProgressOutputSchema,
  EvalSuiteRunIdInputSchema,
  EvalSuiteRunStateOutputSchema,
  EvalSuiteStartInputSchema,
  EvalSuiteStartOutputSchema,
  EvalSuiteTaskInputSchema,
  EvalSuiteTaskOutputSchema,
  EvalSuiteTasksInputSchema,
  EvalSuiteTasksOutputSchema,
  EvalSuiteTrendInputSchema,
  EvalSuiteTrendOutputSchema,
} from '../schemas';

// ---------------------------------------------------------------------------
// Eval suite — views over `evals.db` (plan 02 Task G1), and starting,
// watching and cancelling a web-started run (T9b). See schema/eval-suite.ts.
// ---------------------------------------------------------------------------

/** @experimental */
export const evalSuite = {
  list: oc.output(EvalSuiteListOutputSchema),
  trend: oc.input(EvalSuiteTrendInputSchema).output(EvalSuiteTrendOutputSchema),
  getRun: oc.input(EvalSuiteGetRunInputSchema).output(EvalSuiteGetRunOutputSchema),
  compare: oc.input(EvalSuiteCompareInputSchema).output(EvalSuiteCompareOutputSchema),
  /** The suite's tasks; held-out rows carry identity and outcomes only. Unknown suite: NOT_FOUND. */
  tasks: oc.input(EvalSuiteTasksInputSchema).output(EvalSuiteTasksOutputSchema),
  /** One task: full for train, identity and outcomes for held-out. Unknown task: NOT_FOUND. */
  task: oc.input(EvalSuiteTaskInputSchema).output(EvalSuiteTaskOutputSchema),
  runState: oc.output(EvalSuiteRunStateOutputSchema),
  start: oc.input(EvalSuiteStartInputSchema).output(EvalSuiteStartOutputSchema),
  progress: oc.input(EvalSuiteRunIdInputSchema).output(EvalSuiteProgressOutputSchema),
  /** Starts `ethos eval import <suite>` in the background; a second import while one runs is refused. */
  importPublic: oc.input(EvalSuiteImportInputSchema).output(EvalSuiteImportOutputSchema),
  /** The in-memory import state; `idle` when none ran in this process. */
  importState: oc.output(EvalSuiteImportOutputSchema),
  /** Aborts the run; it ends as the runner records a caller abort. Answers like `progress`. */
  cancel: oc.input(EvalSuiteRunIdInputSchema).output(EvalSuiteProgressOutputSchema),
};
