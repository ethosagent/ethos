// The body of the `eval-nightly` / `eval-weekly` system tasks (plan 02 F2, F3).
// `buildSystemTaskHandlers` (../wiring.ts) binds the real collaborators; the
// tests in `__tests__/eval-cron.test.ts` and `eval-cron-delivery.test.ts` bind
// stubs.

import { type EthosConfig, resolveEvalSuite } from '@ethosagent/config';
import {
  alertChangedFields,
  type EvalRegressionEvent,
  nightlySpec,
  nightlyYieldsToWeekly,
  type RunSpec,
  type RunSummary,
  renderAlertMessage,
  renderCleanSummary,
  renderRunMarkdown,
  renderRunNotice,
  type SQLiteEvalStore,
  suitePass1FromSummaryJson,
  weeklySpec,
} from '@ethosagent/wiring';

type AlertRow = ReturnType<SQLiteEvalStore['alerts']>[number];

export interface EvalCronDeps {
  /** `runEvalSuite` bound to this deployment's config. */
  run: (spec: RunSpec) => Promise<RunSummary>;
  /** The eval store's `alerts(runId)`: what `analyzeRun` wrote for the run. */
  alerts: (runId: string) => AlertRow[];
  /** A stored run's `summaryJson` (the alert's baseline run), for its pass@1. */
  runSummaryJson: (runId: string) => string | undefined;
  /** Writes one `eval.regression` observability event (D16 (2)). */
  recordRegression: (event: EvalRegressionEvent) => void;
  /** A side effect failed but the run stands: log it. */
  onError: (message: string, err: unknown) => void;
  /** Where the job's full report is persisted, named in the channel text. */
  reportRef: (job: string) => string;
  now: () => Date;
}

/**
 * What the cron job does with a run (R23): `output` is persisted as the run
 * file, `delivery` is what the job's origin channel gets ('' → nothing).
 */
export interface ScheduledEvalResult {
  output: string;
  delivery: string;
}

/**
 * Run one scheduled eval. The output is the markdown report
 * (`renderRunMarkdown`); the delivery is the short channel text (U1–U3):
 * the alert message when the run alerted, a one-line notice when the run or
 * a suite is invalid, the clean summary only with `evalSuite.alert.onClean`,
 * and nothing otherwise. The nightly run yields to the weekly run on the
 * weekly day (R22, `nightlyYieldsToWeekly`) and delivers nothing. A failed run
 * throws: the cron tick logs it and stamps `lastError`.
 */
export async function runScheduledEval(
  kind: 'nightly' | 'weekly',
  config: EthosConfig,
  deps: EvalCronDeps,
): Promise<ScheduledEvalResult> {
  const today = deps.now();
  if (kind === 'nightly' && nightlyYieldsToWeekly(config, today)) {
    return {
      output: 'Eval nightly skipped: the weekly eval run owns today (evalSuite.weekly.cron).\n',
      delivery: '',
    };
  }
  const job = `eval-${kind}`;
  const spec = kind === 'nightly' ? nightlySpec(config, today) : weeklySpec(config);
  const summary = await deps.run(spec);
  // The run is finished and paid for: an unreadable alert row must not lose its report.
  let alerts: AlertRow[];
  try {
    alerts = deps.alerts(summary.runId);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const notice = renderRunNotice(job, summary);
    const unreadable = `${job}: alerts unreadable (${reason}) — see the full report: ${deps.reportRef(job)}`;
    return {
      output: renderRunMarkdown(summary, [], reason),
      delivery: [notice, unreadable].filter((t) => t !== null).join('\n\n'),
    };
  }
  recordRegressions(alerts, deps);
  return {
    output: renderRunMarkdown(summary, alerts),
    delivery: channelText(job, config, summary, alerts, deps),
  };
}

/** U4: one `eval.regression` event per alert row. A failed write never fails the run. */
function recordRegressions(alerts: readonly AlertRow[], deps: EvalCronDeps): void {
  for (const alert of alerts) {
    try {
      deps.recordRegression({
        runId: alert.runId,
        suiteId: alert.suiteId,
        severity: alert.severity,
        delta: alert.delta,
        ciUpper: alert.ciHigh,
        changed: alertChangedFields(alert),
      });
    } catch (err) {
      deps.onError(`eval.regression event for ${alert.alertId} was not written`, err);
    }
  }
}

/** U1–U3: the notice first (one line), then the alert message, else the opt-in clean summary. */
function channelText(
  job: string,
  config: EthosConfig,
  summary: RunSummary,
  alerts: readonly AlertRow[],
  deps: EvalCronDeps,
): string {
  const parts: string[] = [];
  const notice = renderRunNotice(job, summary);
  if (notice !== null) parts.push(notice);
  if (alerts.length > 0) {
    parts.push(
      renderAlertMessage({
        job,
        summary,
        alerts,
        baselinePass1: baselineScores(alerts, deps),
        reportRef: deps.reportRef(job),
      }),
    );
  }
  if (parts.length === 0 && resolveEvalSuite(config).alert.onClean) {
    parts.push(renderCleanSummary(job, summary));
  }
  return parts.join('\n\n');
}

/** Each alerted suite's pass@1 in its baseline run; an unreadable one is left out (`n/a`). */
function baselineScores(alerts: readonly AlertRow[], deps: EvalCronDeps): Map<string, number> {
  const out = new Map<string, number>();
  for (const alert of alerts) {
    let summaryJson: string | undefined;
    try {
      summaryJson = deps.runSummaryJson(alert.baselineRunId);
    } catch (err) {
      deps.onError(`baseline run ${alert.baselineRunId} unreadable`, err);
      continue;
    }
    const pass1 = suitePass1FromSummaryJson(summaryJson, alert.suiteId);
    if (pass1 !== null) out.set(alert.suiteId, pass1);
  }
  return out;
}
