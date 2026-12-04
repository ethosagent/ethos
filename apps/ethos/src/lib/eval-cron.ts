// The body of the `eval-nightly` / `eval-weekly` system tasks (plan 02 F2).
// `buildSystemTaskHandlers` (../wiring.ts) binds the real collaborators; the
// tests in `__tests__/eval-cron.test.ts` bind stubs.

import type { EthosConfig } from '@ethosagent/config';
import {
  nightlySpec,
  nightlyYieldsToWeekly,
  type RunSpec,
  type RunSummary,
  renderRunMarkdown,
  type SQLiteEvalStore,
  weeklySpec,
} from '@ethosagent/wiring';

export interface EvalCronDeps {
  /** `runEvalSuite` bound to this deployment's config. */
  run: (spec: RunSpec) => Promise<RunSummary>;
  /** The eval store's `alerts(runId)`: what `analyzeRun` wrote for the run. */
  alerts: (runId: string) => ReturnType<SQLiteEvalStore['alerts']>;
  now: () => Date;
}

/**
 * Run one scheduled eval and return its cron output: the markdown report
 * (`renderRunMarkdown`). The nightly run yields to the weekly run on the
 * weekly day (R22, `nightlyYieldsToWeekly`) and says so instead of running.
 * A failed run throws: the cron tick logs it and stamps `lastError`.
 */
export async function runScheduledEval(
  kind: 'nightly' | 'weekly',
  config: EthosConfig,
  deps: EvalCronDeps,
): Promise<string> {
  const today = deps.now();
  if (kind === 'nightly' && nightlyYieldsToWeekly(config, today)) {
    return 'Eval nightly skipped: the weekly eval run owns today (evalSuite.weekly.cron).\n';
  }
  const spec = kind === 'nightly' ? nightlySpec(config, today) : weeklySpec(config);
  const summary = await deps.run(spec);
  // The run is finished and paid for: an unreadable alert row must not lose its report.
  try {
    return renderRunMarkdown(summary, deps.alerts(summary.runId));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return renderRunMarkdown(summary, [], reason);
  }
}
