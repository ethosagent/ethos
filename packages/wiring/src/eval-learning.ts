// Plan 02 F4 — the eval suite's two seams into learning (the #1 flywheel).
// Wiring is the one layer that joins eval-harness with learning-inbox and
// experience: eval-harness imports neither (learning-inbox already imports
// eval-harness, so the reverse edge would be a cycle).
//
//   - `evalTasksForLearning`  the only producer of `CaptureCasesOptions.evalTasks`
//   - `evalLearningSuites`    the U11 gate `freezeNightlyCases` applies
//   - `evalOutcomeSignals`    the reserved `eval` signal kind (U10), not registered

import { type EthosConfig, resolveEvalSuite } from '@ethosagent/config';
import { learningCaseTask, learningTasks } from '@ethosagent/eval-harness';
import type { EvalAttemptRow } from '@ethosagent/eval-store';
import { evidenceOf, type OutcomeSignal } from '@ethosagent/experience';
import type { EvalCaseTask } from '@ethosagent/learning-inbox';
import { builtinSuitesDirOn, resolveSuite, type SuiteRoots, suiteRootOf } from './eval-run';

/**
 * U11: the suites whose train tasks may feed learning, or null when neither
 * scheduled run (`evalSuite.nightly.enabled`, `evalSuite.weekly.enabled`) is
 * on. An operator who never turned evals on gets learning exactly as before F4.
 * Pinned by `eval-learning.test.ts` ('freezeNightlyCases U11 gate').
 */
export function evalLearningSuites(config: Pick<EthosConfig, 'evalSuite'>): string[] | null {
  const settings = resolveEvalSuite(config);
  if (!settings.nightly.enabled && !settings.weekly.enabled) return null;
  return settings.suites;
}

export interface EvalLearningEnv extends Omit<SuiteRoots, 'builtinSuitesDir'> {
  /** Suite ids to read (`evalLearningSuites`). A personality's suite outside this list adds nothing. */
  suites: readonly string[];
  /** Defaults to `<repo>/evals/suites` when it exists (`builtinSuitesDirOn`), as `runEvalSuite` does. */
  builtinSuitesDir?: string;
}

/**
 * The `CaptureCasesOptions.evalTasks` producer for one personality (D8.1).
 *
 * Reads each listed suite the way `runEvalSuite` does (`resolveSuite`:
 * built-in first, then `<dataDir>/evals/suites`), loading `split: 'train'`
 * only, then keeps what `learningTasks` keeps (train, non-public, this
 * personality's tasks, answer/tool/rubric checkers) and what one replay case
 * can hold (`learningCaseTask`). Held-out tasks are never loaded here and
 * `learningTasks` would drop them again; pinned by
 * `heldout-never-reaches-learning.test.ts`.
 *
 * A listed suite that is not on disk (a bundled build without built-ins) adds
 * nothing; one that is on disk but does not load throws, as `runEvalSuite`
 * does, so a broken bank is loud rather than silently unlearned.
 */
export function evalTasksForLearning(
  personalityId: string,
  env: EvalLearningEnv,
): () => Promise<EvalCaseTask[]> {
  return async () => {
    const roots: SuiteRoots = {
      storage: env.storage,
      dataDir: env.dataDir,
      builtinSuitesDir: env.builtinSuitesDir ?? (await builtinSuitesDirOn(env.storage)),
    };
    const out: EvalCaseTask[] = [];
    for (const suiteId of env.suites) {
      if ((await suiteRootOf(roots, suiteId)) === undefined) continue;
      const suite = await resolveSuite(roots, suiteId, 'train');
      const bank = { suites: [{ manifest: suite.manifest, tasks: suite.tasks }], errors: [] };
      for (const task of learningTasks(bank, personalityId)) {
        const caseTask = learningCaseTask(task);
        if (caseTask !== null) out.push(caseTask);
      }
    }
    return out;
  };
}

/** A checker's pass/fail is graded, not inferred, so it sits with a goal's command verdict. */
const EVAL_SIGNAL_CONFIDENCE = 0.9;

export interface EvalSignalReader {
  attempts(
    runId: string,
  ): Array<
    Pick<EvalAttemptRow, 'taskId' | 'split' | 'source' | 'attempt' | 'outcome' | 'createdAt'>
  >;
}

/**
 * The flywheel's reserved `eval` signal kind (U10, plan 02 Interfaces #1): one
 * session-level signal per scored train attempt of `runId`.
 *
 *  - Train only: an attempt is kept when `split === 'train'` and its source is
 *    not `public`; held-out, public and any other split are dropped.
 *  - `infra_error` gives no signal (D10: not the agent's outcome). `pass` is
 *    `success`; every other scored outcome (`fail`, `timeout`,
 *    `budget_exceeded`, `agent_error`) is `failure`.
 *  - `sessionId` is synthetic, `eval:<runId>:<taskId>`, with `messageId: null`.
 *  - Evidence is the task id, attempt and outcome only, never transcript or
 *    checker text, through `evidenceOf` (redacted, ≤ 200 characters).
 * Pinned by `eval-learning.test.ts` ('evalOutcomeSignals (U10)').
 *
 * NOT registered as a flywheel source (`extraSources`) on purpose: the labeller
 * reads real sessions from `sessions.db`, and eval attempts run in isolated
 * homes (D5, D8.2), so these ids name no session it can open. Registration
 * waits for the flywheel to accept session-less signals.
 */
export function evalOutcomeSignals(runId: string, reader: EvalSignalReader): OutcomeSignal[] {
  const out: OutcomeSignal[] = [];
  for (const row of reader.attempts(runId)) {
    if (row.split !== 'train' || row.source === 'public') continue;
    if (row.outcome === 'infra_error') continue;
    out.push({
      source: 'eval',
      sessionId: `eval:${runId}:${row.taskId}`,
      messageId: null,
      polarity: row.outcome === 'pass' ? 'success' : 'failure',
      confidence: EVAL_SIGNAL_CONFIDENCE,
      evidence: evidenceOf(`eval ${row.outcome}: ${row.taskId} (attempt ${row.attempt})`),
      observedAt: new Date(row.createdAt).toISOString(),
    });
  }
  return out;
}
