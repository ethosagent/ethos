import { oc } from '@orpc/contract';
import {
  EvalSuiteCompareInputSchema,
  EvalSuiteCompareOutputSchema,
  EvalSuiteGetRunInputSchema,
  EvalSuiteGetRunOutputSchema,
  EvalSuiteListOutputSchema,
  EvalSuiteProgressOutputSchema,
  EvalSuiteRunIdInputSchema,
  EvalSuiteRunStateOutputSchema,
  EvalSuiteStartInputSchema,
  EvalSuiteStartOutputSchema,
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
  runState: oc.output(EvalSuiteRunStateOutputSchema),
  start: oc.input(EvalSuiteStartInputSchema).output(EvalSuiteStartOutputSchema),
  progress: oc.input(EvalSuiteRunIdInputSchema).output(EvalSuiteProgressOutputSchema),
  /** Aborts the run; it ends as the runner records a caller abort. Answers like `progress`. */
  cancel: oc.input(EvalSuiteRunIdInputSchema).output(EvalSuiteProgressOutputSchema),
};
