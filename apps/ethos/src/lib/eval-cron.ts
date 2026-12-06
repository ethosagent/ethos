// The body of the `eval-nightly` / `eval-weekly` / `eval-public-swebench-verified`
// system tasks (plan 02 F2, F3; plan 02b D11).
// `buildSystemTaskHandlers` (../wiring.ts) binds the real collaborators; the
// tests in `__tests__/eval-cron.test.ts` and `eval-cron-delivery.test.ts` bind
// stubs.

import { type EthosConfig, resolveEvalSuite } from '@ethosagent/config';
import {
  alertChangedFields,
  capChannelText,
  type EvalRegressionEvent,
  isPublicPreflightRefusal,
  nightlySpec,
  nightlyYieldsToWeekly,
  publicMonthlySpec,
  type RunSpec,
  type RunSummary,
  renderAlertMessage,
  renderCleanSummary,
  renderRunMarkdown,
  renderRunNotice,
  type SQLiteEvalStore,
  weeklySpec,
} from '@ethosagent/wiring';

type AlertRow = ReturnType<SQLiteEvalStore['alerts']>[number];

export interface EvalCronDeps {
  /** `runEvalSuite` bound to this deployment's config. */
  run: (spec: RunSpec) => Promise<RunSummary>;
  /** The eval store's `alerts(runId)`: what `analyzeRun` wrote for the run. */
  alerts: (runId: string) => AlertRow[] | Promise<AlertRow[]>;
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

/** The system job (and cron output directory) of each scheduled kind. */
const JOB_IDS = {
  nightly: 'eval-nightly',
  weekly: 'eval-weekly',
  monthly: 'eval-public-swebench-verified',
} as const;

/**
 * Run one scheduled eval. The output is the markdown report
 * (`renderRunMarkdown`); the delivery is the short channel text (U1–U3):
 * the alert message when the run alerted, a one-line notice when the run or
 * a suite is invalid, the clean summary only with `evalSuite.alert.onClean`,
 * and nothing otherwise. The nightly run yields to the weekly run on the
 * weekly day (R22, `nightlyYieldsToWeekly`) and delivers nothing. A failed run
 * throws: the cron tick logs it and stamps `lastError`.
 *
 * The `monthly` public run never reads or delivers an alert (plan 02b D11;
 * `analyzeRun` writes none for it, pinned by `analyze-regression.test.ts`). A
 * refused pre-flight (`isPublicPreflightRefusal`: the marker `publicSuitePreflight`
 * sets) is delivered as a notice instead of thrown, so the operator hears of it;
 * any other error, `INVALID_INPUT` included, throws (`eval-cron.test.ts`).
 */
export async function runScheduledEval(
  kind: 'nightly' | 'weekly' | 'monthly',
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
  const job = JOB_IDS[kind];
  const spec =
    kind === 'nightly'
      ? nightlySpec(config, today)
      : kind === 'weekly'
        ? weeklySpec(config)
        : publicMonthlySpec(config);
  let summary: RunSummary;
  try {
    summary = await deps.run(spec);
  } catch (err) {
    if (kind === 'monthly' && isPublicPreflightRefusal(err)) {
      const refused = capChannelText(
        `${job} refused: ${bounded(err.cause)}. ${bounded(err.action)}`,
      );
      return { output: `${refused}\n`, delivery: refused };
    }
    throw err;
  }
  if (kind === 'monthly') {
    return {
      output: renderRunMarkdown(summary, []),
      delivery: channelText(job, config, summary, [], deps, false),
    };
  }
  // The run is finished and paid for: an unreadable alert row must not lose its report.
  let alerts: AlertRow[];
  try {
    alerts = await deps.alerts(summary.runId);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const unreadable =
      `${job}: alerts unreadable (${bounded(reason)}) — ` +
      `see the full report: ${deps.reportRef(job)}`;
    return {
      output: renderRunMarkdown(summary, [], reason),
      delivery: joinParts([renderRunNotice(job, summary), unreadable]),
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

/** U1–U3: the notice first, then the alert message, else the opt-in clean summary. */
function channelText(
  job: string,
  config: EthosConfig,
  summary: RunSummary,
  alerts: readonly AlertRow[],
  deps: EvalCronDeps,
  compared = true,
): string {
  const notice = renderRunNotice(job, summary);
  const alert =
    alerts.length > 0
      ? renderAlertMessage({ job, summary, alerts, reportRef: deps.reportRef(job) })
      : null;
  if (notice === null && alert === null) {
    return resolveEvalSuite(config).alert.onClean
      ? renderCleanSummary(job, summary, { compared })
      : '';
  }
  return joinParts([notice, alert]);
}

/** Longest error text quoted in a channel line; the full text is in the report. */
const REASON_MAX_CHARS = 200;

function bounded(text: string): string {
  return text.length <= REASON_MAX_CHARS ? text : `${text.slice(0, REASON_MAX_CHARS - 1)}…`;
}

/** Each part is capped on its own; the joined text is capped again. */
function joinParts(parts: ReadonlyArray<string | null>): string {
  return capChannelText(parts.filter((p) => p !== null).join('\n\n'));
}
