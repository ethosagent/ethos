import { z } from 'zod';
import type { AnalysisAlertRow } from './analyze';
import type { RunSummary } from './run-spec';
import { pass1WithCi } from './score';
import type { AttemptOutcome } from './suite-runner';

const nonEmpty = z.string().min(1);

const PublishableFingerprintSchema = z
  .object({
    ethosVersion: nonEmpty,
    provider: nonEmpty,
    model: nonEmpty,
    personalityId: nonEmpty,
    personalityHash: nonEmpty,
    toolsetHash: nonEmpty,
    suiteVersion: nonEmpty,
    taskSetHash: nonEmpty,
    temperature: z.number(),
    seedPolicy: nonEmpty,
    images: z.record(nonEmpty, nonEmpty).refine((images) => Object.keys(images).length > 0),
    gitSha: nonEmpty.optional(),
    tierOverride: nonEmpty.optional(),
    adapterVersion: nonEmpty,
    datasetRevision: nonEmpty,
  })
  .strict();

const RunSpecSchema = z
  .object({
    taskIds: z.array(nonEmpty).optional(),
    /** Planned task ids per suite (`runEvalSuite`); wins over `taskIds` for one suite's report. */
    suiteTaskIds: z.record(nonEmpty, z.array(nonEmpty)).optional(),
    runSeed: nonEmpty.optional(),
  })
  .passthrough();

/** `RunFingerprint` (fingerprint.ts): one fingerprint per suite; each is checked on its own. */
const RunFingerprintSchema = z.object({ suites: z.record(nonEmpty, z.unknown()) }).passthrough();

export type PublishableRunStatus =
  | 'running'
  | 'completed'
  | 'budget_stopped'
  | 'invalid'
  | 'failed';

export interface PublishableRun {
  status: PublishableRunStatus;
  plannedAttempts: number;
  specJson: string;
  fingerprintJson: string;
}

export interface PublishableAttempt {
  suiteId: string;
  taskId: string;
  outcome: AttemptOutcome;
}

export interface PublishableReport {
  suiteId: string;
  adapterVersion: string;
  datasetRevision: string;
  model: string;
  provider: string;
  ethosVersion: string;
  attempts: number;
  pass1: number;
  ci95: [number, number];
  infraErrorRate: number;
}

export type PublishableReportOk = { ok: true; report: PublishableReport };
export type PublishableReportRefused = { ok: false; cause: string; action: string };
export type PublishableReportResult = PublishableReportOk | PublishableReportRefused;

function attemptCountMeetsCoverage(attemptCount: number, plannedAttempts: number): boolean {
  if (plannedAttempts <= 0) return attemptCount > 0;
  return attemptCount * 5 >= plannedAttempts * 4;
}

/** Valid run = completed or budget_stopped with ≥80% of planned attempts recorded (C5). */
export function runIsValid(run: PublishableRun, attemptCount: number): boolean {
  if (run.status !== 'completed' && run.status !== 'budget_stopped') {
    return false;
  }
  return attemptCountMeetsCoverage(attemptCount, run.plannedAttempts);
}

// Planned set: the suite's `spec.suiteTaskIds[suiteId]`, else `spec.taskIds`;
// every listed id needs ≥1 attempt. Neither present: the distinct task ids seen.
function plannedTaskIds(
  run: PublishableRun,
  suiteId: string,
  attempts: readonly PublishableAttempt[],
): Set<string> {
  const spec = parsedSpec(run);
  const taskIds = spec?.suiteTaskIds?.[suiteId] ?? spec?.taskIds;
  if (taskIds !== undefined && taskIds.length > 0) {
    return new Set(taskIds);
  }
  return new Set(attempts.map((a) => a.taskId));
}

function parsedSpec(run: PublishableRun): z.infer<typeof RunSpecSchema> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.specJson);
  } catch {
    return null;
  }
  const spec = RunSpecSchema.safeParse(parsed);
  return spec.success ? spec.data : null;
}

/** Bootstrap seed: the run's `runSeed` when the spec carries one, else the run's own spec + fingerprint text. */
function bootstrapSeed(run: PublishableRun): string {
  return parsedSpec(run)?.runSeed ?? `${run.specJson}\0${run.fingerprintJson}`;
}

/** D9 scoring is `pass1WithCi` (score.ts), seeded from the run. */
function scoreAttempts(
  run: PublishableRun,
  attempts: readonly PublishableAttempt[],
): { pass1: number; ci95: [number, number] } {
  return pass1WithCi(attempts, bootstrapSeed(run));
}

function infraErrorRate(attempts: readonly PublishableAttempt[]): number {
  if (attempts.length === 0) {
    return Number.NaN;
  }
  const infra = attempts.filter((a) => a.outcome === 'infra_error').length;
  return infra / attempts.length;
}

function fingerprintRefusal(
  parsed: z.ZodSafeParseError<z.infer<typeof PublishableFingerprintSchema>>,
): PublishableReportRefused {
  const missingModel = parsed.error.issues.some(
    (issue) => issue.path.length === 1 && issue.path[0] === 'model',
  );
  if (missingModel) {
    return {
      ok: false,
      cause: 'run fingerprint is missing field "model"',
      action: 'Re-run with a complete config fingerprint (D13).',
    };
  }
  const missingAdapter = parsed.error.issues.some(
    (issue) => issue.path.length === 1 && issue.path[0] === 'adapterVersion',
  );
  if (missingAdapter) {
    return {
      ok: false,
      cause: 'run fingerprint is missing field "adapterVersion"',
      action: 'Re-run with adapterVersion in the fingerprint for public publishing.',
    };
  }
  const first = parsed.error.issues[0];
  const path = first && first.path.length > 0 ? String(first.path[0]) : 'fingerprint';
  return {
    ok: false,
    cause: `run fingerprint is missing or invalid field "${path}"`,
    action: 'Re-run with a complete config fingerprint (D13).',
  };
}

function refused(cause: string, action: string): PublishableReportRefused {
  return { ok: false, cause, action };
}

/**
 * The D12 publish field set for ONE suite of a run (R12): the run must be
 * valid as a whole, and the suite's own attempts, planned tasks, infra rate
 * and fingerprint (`fingerprint.suites[suiteId]`) must pass. `opts.suiteId`
 * may be omitted only when the run covers a single suite.
 */
export function publishableReport(
  run: PublishableRun,
  allAttempts: readonly PublishableAttempt[],
  opts: { suiteId?: string } = {},
): PublishableReportResult {
  if (!runIsValid(run, allAttempts.length)) {
    return refused(
      `run status is not valid (status=${run.status}, attempts=${allAttempts.length}/${run.plannedAttempts})`,
      'Complete the run with status completed or budget_stopped and at least 80% coverage before publishing.',
    );
  }

  let fingerprintRaw: unknown;
  try {
    fingerprintRaw = JSON.parse(run.fingerprintJson);
  } catch {
    return refused(
      'run fingerprint is not valid JSON',
      'Re-run with a complete config fingerprint (D13).',
    );
  }
  const runFingerprint = RunFingerprintSchema.safeParse(fingerprintRaw);
  if (!runFingerprint.success) {
    return refused(
      'run fingerprint has no per-suite entries',
      'Re-run through ethos eval suite run, which records one fingerprint per suite.',
    );
  }
  const suiteIds = Object.keys(runFingerprint.data.suites).sort();
  const suiteId = opts.suiteId ?? (suiteIds.length === 1 ? suiteIds[0] : undefined);
  if (suiteId === undefined) {
    return refused(
      `run covers several suites (${suiteIds.join(', ')})`,
      'Pass --suite <id> to publish one of them.',
    );
  }
  if (!Object.hasOwn(runFingerprint.data.suites, suiteId)) {
    return refused(`run has no suite "${suiteId}"`, `Pass one of: ${suiteIds.join(', ')}.`);
  }

  const attempts = allAttempts.filter((a) => a.suiteId === suiteId);
  if (attempts.length === 0) {
    return refused('run has no attempts', 'Record at least one attempt before publishing.');
  }

  for (const taskId of plannedTaskIds(run, suiteId, attempts)) {
    if (!attempts.some((a) => a.taskId === taskId)) {
      return refused(
        `planned task "${taskId}" has no attempt`,
        'Finish every task in the planned set before publishing.',
      );
    }
  }

  const rate = infraErrorRate(attempts);
  if (!Number.isFinite(rate) || rate > 0.05) {
    return refused(
      `infra error rate ${Number.isFinite(rate) ? rate.toFixed(4) : 'n/a'} exceeds 0.05`,
      'Re-run with infra failures below 5% before publishing numbers.',
    );
  }

  const fingerprint = PublishableFingerprintSchema.safeParse(runFingerprint.data.suites[suiteId]);
  if (!fingerprint.success) {
    return fingerprintRefusal(fingerprint);
  }

  const { pass1, ci95 } = scoreAttempts(run, attempts);

  return {
    ok: true,
    report: {
      suiteId,
      adapterVersion: fingerprint.data.adapterVersion,
      datasetRevision: fingerprint.data.datasetRevision,
      model: fingerprint.data.model,
      provider: fingerprint.data.provider,
      ethosVersion: fingerprint.data.ethosVersion,
      attempts: attempts.length,
      pass1,
      ci95,
      infraErrorRate: rate,
    },
  };
}

// ---------------------------------------------------------------------------
// Run report as markdown (plan 02 F2, R21)
// ---------------------------------------------------------------------------

/** `changedJson` as `analyzeRun` writes it (analyze.ts): read, never cast. */
const AlertChangeSchema = z.object({
  changed: z.array(z.string()),
  from: z.record(z.string(), z.unknown()),
  to: z.record(z.string(), z.unknown()),
  categories: z.array(z.object({ category: z.string(), tasks: z.number(), delta: z.number() })),
});

function pct(x: number): string {
  return Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : 'n/a';
}

/** A pass-rate difference in percentage points, signed. */
function pts(x: number): string {
  return `${x < 0 ? '' : '+'}${(x * 100).toFixed(1)}`;
}

function fieldValue(v: unknown): string {
  return typeof v === 'string' || typeof v === 'number' ? String(v) : JSON.stringify(v ?? null);
}

function alertLines(alert: AnalysisAlertRow): string[] {
  const lines = [
    `- **${alert.severity.toUpperCase()}** ${alert.suiteId}: ${pts(alert.delta)} pts ` +
      `(95% CI ${pts(alert.ciLow)} to ${pts(alert.ciHigh)}) vs ${alert.baselineRunId}`,
  ];
  const change = changeOf(alert);
  if (change === null) {
    lines.push('  - details unreadable');
    return lines;
  }
  const { changed, from, to, categories } = change;
  if (changed.length > 0) {
    const fields = changed.map((f) => `${f} (${fieldValue(from[f])} → ${fieldValue(to[f])})`);
    lines.push(`  - changed: ${fields.join(', ')}`);
  }
  if (categories.length > 0) {
    const moved = categories.map((c) => `${c.category} ${pts(c.delta)} pts (${c.tasks} tasks)`);
    lines.push(`  - moved most: ${moved.join(', ')}`);
  }
  return lines;
}

/**
 * One finished run as markdown: the run's status, spend and infra rate, a row
 * per suite score (pass@1 with its 95% CI, attempts / tasks, flaky tasks,
 * status), then each alert with its delta, the fingerprint fields that changed
 * and the categories that moved most. Pure. The scheduled `eval-nightly` /
 * `eval-weekly` jobs write it as their cron output; `ethos eval` reuses it.
 */
export function renderRunMarkdown(
  summary: RunSummary,
  alerts: readonly AnalysisAlertRow[],
  /** Why the alerts could not be read; says so instead of "No regression alert.". */
  alertsUnreadable?: string,
): string {
  const lines = [
    `## Eval run ${summary.runId} (${summary.status})`,
    '',
    `Spent $${summary.spentUsd.toFixed(2)} · infra errors ${pct(summary.infraErrorRate)}`,
    '',
    '| Suite | Split | pass@1 | 95% CI | Attempts / tasks | Flaky | Status |',
    '|---|---|---|---|---|---|---|',
  ];
  for (const s of summary.perSuite) {
    const ci =
      Number.isFinite(s.ci95[0]) && Number.isFinite(s.ci95[1])
        ? `${(s.ci95[0] * 100).toFixed(1)}–${pct(s.ci95[1])}`
        : 'n/a';
    lines.push(
      `| ${s.suiteId} | ${s.split} | ${pct(s.pass1)} | ${ci} | ${s.attempts} / ${s.tasks} | ` +
        `${s.flakyTasks ?? 0} | ${s.status} |`,
    );
  }
  lines.push('');
  if (alertsUnreadable !== undefined) {
    lines.push(`alerts unreadable: ${alertsUnreadable}`);
  } else if (alerts.length === 0) {
    lines.push('No regression alert.');
  } else {
    lines.push('### Alerts', '');
    for (const alert of alerts) lines.push(...alertLines(alert));
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Short channel texts for a scheduled run (plan 02 F3, U1–U3)
// ---------------------------------------------------------------------------

/**
 * Upper bound on every channel text below. Under Telegram's 4096-character
 * message limit with room for a platform prefix; the full report is the
 * persisted cron output, so cutting here loses nothing.
 */
export const ALERT_MESSAGE_MAX_CHARS = 3500;

/** Categories listed per alert in the channel text. */
const TOP_CATEGORIES = 3;

const TRUNCATED = '… truncated';

function changeOf(alert: AnalysisAlertRow): z.infer<typeof AlertChangeSchema> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(alert.changedJson);
  } catch {
    return null;
  }
  const change = AlertChangeSchema.safeParse(raw);
  return change.success ? change.data : null;
}

/** The fingerprint fields an alert says changed; `[]` when its details are unreadable. */
export function alertChangedFields(alert: AnalysisAlertRow): string[] {
  return changeOf(alert)?.changed ?? [];
}

/** The suite's headline score: its combined (`split: 'all'`) entry, else its first. */
function headline<T extends { suiteId: string; split: string }>(
  perSuite: readonly T[],
  suiteId: string,
): T | undefined {
  const own = perSuite.filter((s) => s.suiteId === suiteId);
  return own.find((s) => s.split === 'all') ?? own[0];
}

/** Suite ids in first-seen order. */
function suiteIds(perSuite: readonly { suiteId: string }[]): string[] {
  return [...new Set(perSuite.map((s) => s.suiteId))];
}

const StoredSummarySchema = z.object({
  perSuite: z.array(z.object({ suiteId: z.string(), split: z.string(), pass1: z.number() })),
});

/**
 * A suite's headline pass@1 from a stored run's `summaryJson` (the
 * `RunSummary` `runEvalSuite` persists), or `null` when it is absent or
 * unreadable. The alert text reads the baseline run's score through this.
 */
export function suitePass1FromSummaryJson(
  summaryJson: string | undefined,
  suiteId: string,
): number | null {
  if (summaryJson === undefined) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(summaryJson);
  } catch {
    return null;
  }
  const parsed = StoredSummarySchema.safeParse(raw);
  if (!parsed.success) return null;
  return headline(parsed.data.perSuite, suiteId)?.pass1 ?? null;
}

/** `body` then `footer`, cut so the whole fits `ALERT_MESSAGE_MAX_CHARS`. */
function capped(body: string, footer?: string): string {
  const tail = footer === undefined ? '' : `\n\n${footer}`;
  if (body.length + tail.length <= ALERT_MESSAGE_MAX_CHARS) return `${body}${tail}`;
  const room = Math.max(0, ALERT_MESSAGE_MAX_CHARS - tail.length - TRUNCATED.length - 1);
  return `${body.slice(0, room)}\n${TRUNCATED}${tail}`.slice(0, ALERT_MESSAGE_MAX_CHARS);
}

export interface AlertMessageInput {
  /** The cron job, e.g. `eval-nightly`. */
  job: string;
  summary: RunSummary;
  alerts: readonly AnalysisAlertRow[];
  /** Headline pass@1 of each alerted suite in its baseline run; missing → `n/a`. */
  baselinePass1?: ReadonlyMap<string, number>;
  /** Where the full report is, named on the last line. */
  reportRef: string;
}

/**
 * The channel text for a run with regression alerts (U1): one block per alert
 * with severity, suite, pass@1 now vs baseline, the paired delta with its 95%
 * CI, the fingerprint fields that changed and the categories that moved most,
 * then a line naming the full report. Capped at `ALERT_MESSAGE_MAX_CHARS`.
 */
export function renderAlertMessage(input: AlertMessageInput): string {
  const { job, summary, alerts } = input;
  const n = alerts.length;
  const lines = [`${job}: ${n} regression alert${n === 1 ? '' : 's'} (run ${summary.runId})`];
  for (const alert of alerts) {
    const now = headline(summary.perSuite, alert.suiteId)?.pass1 ?? Number.NaN;
    const base = input.baselinePass1?.get(alert.suiteId) ?? Number.NaN;
    lines.push(
      '',
      `${alert.severity.toUpperCase()} ${alert.suiteId}: pass@1 ${pct(now)} vs ${pct(base)} ` +
        `baseline (${alert.baselineRunId})`,
      `  ${pts(alert.delta)} pts (95% CI ${pts(alert.ciLow)} to ${pts(alert.ciHigh)})`,
    );
    const change = changeOf(alert);
    if (change === null) {
      lines.push('  details unreadable');
      continue;
    }
    if (change.changed.length > 0) {
      const fields = change.changed.map(
        (f) => `${f} (${fieldValue(change.from[f])} → ${fieldValue(change.to[f])})`,
      );
      lines.push(`  changed: ${fields.join(', ')}`);
    }
    const top = change.categories.slice(0, TOP_CATEGORIES);
    if (top.length > 0) {
      const moved = top.map((c) => `${c.category} ${pts(c.delta)} pts (${c.tasks} tasks)`);
      lines.push(`  moved most: ${moved.join(', ')}`);
    }
  }
  return capped(lines.join('\n'), `Full report: ${input.reportRef}`);
}

/**
 * One line for a run whose numbers cannot be trusted (U3): the run is
 * `invalid` or `failed`, or any suite is `invalid`. `null` for a valid run.
 */
export function renderRunNotice(job: string, summary: RunSummary): string | null {
  const invalidSuites = suiteIds(summary.perSuite.filter((s) => s.status === 'invalid'));
  const runBad = summary.status === 'invalid' || summary.status === 'failed';
  if (!runBad && invalidSuites.length === 0) return null;
  let reason: string;
  if (summary.status === 'failed') reason = 'the run did not finish';
  else if (summary.infraErrorRate > 0.05) {
    reason = `infra errors ${pct(summary.infraErrorRate)} — check Docker`;
  } else if (summary.status === 'invalid') {
    reason = 'under 80% of planned attempts — check the budget';
  } else {
    reason = 'over 5% infra errors or under 80% coverage in a suite — see the report';
  }
  const suites = invalidSuites.length > 0 ? ` (invalid suites: ${invalidSuites.join(', ')})` : '';
  const verdict = summary.status === 'failed' ? 'failed' : 'invalid';
  return capped(`${job} ${verdict}: ${reason}${suites}`).replace(/\n/g, ' ');
}

/** The opt-in channel text for a clean, valid run (U3, `alert.onClean`): pass@1 and CI per suite. */
export function renderCleanSummary(job: string, summary: RunSummary): string {
  const lines = [`${job} clean (run ${summary.runId}): no regression`];
  for (const id of suiteIds(summary.perSuite)) {
    const s = headline(summary.perSuite, id);
    if (s === undefined) continue;
    const ci =
      Number.isFinite(s.ci95[0]) && Number.isFinite(s.ci95[1])
        ? `${(s.ci95[0] * 100).toFixed(1)}–${pct(s.ci95[1])}`
        : 'n/a';
    lines.push(`${id}: pass@1 ${pct(s.pass1)} (95% CI ${ci})`);
  }
  return capped(lines.join('\n'));
}
