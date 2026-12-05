import { oc } from '@orpc/contract';
import {
  EvalSuiteCompareInputSchema,
  EvalSuiteCompareOutputSchema,
  EvalSuiteGetRunInputSchema,
  EvalSuiteGetRunOutputSchema,
  EvalSuiteListOutputSchema,
  EvalSuiteTrendInputSchema,
  EvalSuiteTrendOutputSchema,
} from '../schemas';

// ---------------------------------------------------------------------------
// Eval suite — read-only views over `evals.db` (plan 02 Task G1). See
// schema/eval-suite.ts for the shapes. `getRun`, not `run`, so starting a run
// (a later task) can take the verb.
// ---------------------------------------------------------------------------

/** @experimental */
export const evalSuite = {
  list: oc.output(EvalSuiteListOutputSchema),
  trend: oc.input(EvalSuiteTrendInputSchema).output(EvalSuiteTrendOutputSchema),
  getRun: oc.input(EvalSuiteGetRunInputSchema).output(EvalSuiteGetRunOutputSchema),
  compare: oc.input(EvalSuiteCompareInputSchema).output(EvalSuiteCompareOutputSchema),
};
