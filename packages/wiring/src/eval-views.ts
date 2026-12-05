// plan 02 G1: the read views over `evals.db` that `ethos eval trend`,
// `ethos status` and the web `evalSuite.*` RPCs share. One computation, so the
// CLI and the web show the same numbers. Read only: nothing here writes a row,
// and `openEvalReader` never creates `evals.db`. Pinned by
// `__tests__/eval-views.test.ts`.

import {
  alertChangedFields,
  parseSummaryScores,
  previewRegression,
  type RegressionPreview,
  type SummaryScore,
  suiteFingerprintChanges,
  suiteHeadline,
} from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import type { Storage } from '@ethosagent/types';
import { builtinSuitesDirOn, type EvalSuiteListing, listEvalSuitesWith } from './eval-run';

/** The reads these views make; `SQLiteEvalStore` satisfies it. Never a writer. */
export type EvalSuiteReader = Pick<
  SQLiteEvalStore,
  | 'run'
  | 'attempts'
  | 'recentRuns'
  | 'latestRun'
  | 'taskStatus'
  | 'taskStatusesForSuite'
  | 'alerts'
  | 'latestAlert'
  | 'close'
>;

type RunRow = NonNullable<ReturnType<SQLiteEvalStore['run']>>;
type AlertRow = ReturnType<SQLiteEvalStore['alerts']>[number];

/** `<dataDir>/evals/evals.db` opened for reading; `null` when it does not exist (never created). */
export async function openEvalReader(
  dataDir: string,
  storage: Storage,
): Promise<EvalSuiteReader | null> {
  const path = evalsDbPath(dataDir);
  // Opening SQLiteEvalStore creates the directory and the file; a read must not.
  if (!(await storage.exists(path))) return null;
  return new SQLiteEvalStore(path);
}

/**
 * `read` over a reader from `open`, closed before returning — also when `read`
 * throws; `empty()` when there is no `evals.db`. The CLI and the web RPCs both
 * borrow the store this way.
 */
export async function withEvalReader<T>(
  open: () => Promise<EvalSuiteReader | null>,
  read: (reader: EvalSuiteReader) => T,
  empty: () => T,
): Promise<T> {
  const reader = await open();
  if (reader === null) return empty();
  try {
    return read(reader);
  } finally {
    reader.close();
  }
}

/** Built-in and user suites under `dataDir` (`listEvalSuites` with an explicit data dir). */
export async function listEvalSuitesIn(
  dataDir: string,
  storage: Storage,
): Promise<EvalSuiteListing[]> {
  const builtin = await builtinSuitesDirOn(storage);
  return listEvalSuitesWith({
    storage,
    dataDir,
    ...(builtin !== undefined ? { builtinSuitesDir: builtin } : {}),
  });
}

export interface EvalAlertView {
  alertId: string;
  runId: string;
  baselineRunId: string;
  severity: AlertRow['severity'];
  /** Paired pass@1 difference, run − baseline (fraction, not points). */
  delta: number;
  ci95: [number, number];
  /** D13 fingerprint fields that changed against the baseline. */
  changed: string[];
  createdAt: number;
}

export function alertView(a: AlertRow): EvalAlertView {
  return {
    alertId: a.alertId,
    runId: a.runId,
    baselineRunId: a.baselineRunId,
    severity: a.severity,
    delta: a.delta,
    ci95: [a.ciLow, a.ciHigh],
    changed: alertChangedFields(a),
    createdAt: a.createdAt,
  };
}

/** The newest alert `runId` raised for `suiteId`; null when none. */
function runAlert(reader: EvalSuiteReader, runId: string, suiteId: string): EvalAlertView | null {
  const raised = reader
    .alerts(runId)
    .filter((a) => a.suiteId === suiteId)
    .at(-1);
  return raised === undefined ? null : alertView(raised);
}

export interface EvalTaskCounts {
  flaky: number;
  saturated: number;
  retired: number;
}

const NO_TASK_COUNTS: EvalTaskCounts = { flaky: 0, saturated: 0, retired: 0 };

/** D10: the suite's tasks by status, over every task it has an attempt for. */
export function suiteTaskCounts(reader: EvalSuiteReader, suiteId: string): EvalTaskCounts {
  const counts = { ...NO_TASK_COUNTS };
  for (const row of reader.taskStatusesForSuite(suiteId)) {
    if (row.status !== 'active') counts[row.status] += 1;
  }
  return counts;
}

export interface EvalTrendRun {
  runId: string;
  trigger: RunRow['trigger'];
  startedAt: number;
  status: RunRow['status'];
  /** The suite's headline score; null when the summary is unreadable. */
  pass1: number | null;
  ci95: [number, number] | null;
  tasks: number | null;
  flakyTasks: number;
  fingerprintKey: string;
  /** D13 fields of the suite fingerprint that differ from the previous valid run; [] for the first. */
  changed: string[];
  /** The alert this run raised for the suite, if any. */
  alert: EvalAlertView | null;
}

export interface EvalTrendView {
  suiteId: string;
  /** The newest `last` valid runs, newest first. */
  runs: EvalTrendRun[];
  latestAlert: EvalAlertView | null;
  taskCounts: EvalTaskCounts;
}

/** A suite with no valid run (or no `evals.db`). */
export function emptyTrendView(suiteId: string): EvalTrendView {
  return { suiteId, runs: [], latestAlert: null, taskCounts: { ...NO_TASK_COUNTS } };
}

/** `ethos eval trend <suite> --last N` and `evalSuite.trend`. */
export function evalTrend(reader: EvalSuiteReader, suiteId: string, last: number): EvalTrendView {
  // One more than asked, so the oldest shown run is still compared with the run before it.
  const rows = reader.recentRuns(suiteId, { status: 'valid', limit: last + 1 });
  const runs = rows.slice(0, last).map((row, i): EvalTrendRun => {
    const h = suiteHeadline(row.summaryJson, suiteId);
    const older = rows[i + 1];
    return {
      runId: row.runId,
      trigger: row.trigger,
      startedAt: row.startedAt,
      status: row.status,
      pass1: h?.pass1 ?? null,
      ci95: h?.ci95 ?? null,
      tasks: h?.tasks ?? null,
      flakyTasks: h?.flakyTasks ?? 0,
      fingerprintKey: row.suiteFingerprintKey ?? row.fingerprintKey,
      changed: older === undefined ? [] : suiteFingerprintChanges(older, row, suiteId),
      alert: runAlert(reader, row.runId, suiteId),
    };
  });
  const latest = reader.latestAlert(suiteId);
  return {
    suiteId,
    runs,
    latestAlert: latest === null ? null : alertView(latest),
    taskCounts: suiteTaskCounts(reader, suiteId),
  };
}

export interface EvalScheduledRun {
  suiteId: string;
  runId: string;
  trigger: RunRow['trigger'];
  startedAt: number;
  pass1: number;
  ci95: [number, number];
  tasks: number;
  flakyTasks: number;
  /** The alert this run raised for the suite, if any. */
  alert: EvalAlertView | null;
}

/**
 * U18: the suite's newest valid nightly, weekly or monthly run with a readable
 * headline, and its alert. Ad hoc cli/api runs never count. null when none.
 */
export function latestScheduledRun(
  reader: EvalSuiteReader,
  suiteId: string,
): EvalScheduledRun | null {
  let best: { row: RunRow; h: SummaryScore } | null = null;
  for (const trigger of ['nightly', 'weekly', 'monthly'] as const) {
    const row = reader.latestRun(suiteId, { status: 'valid', trigger });
    const h = row === null ? null : suiteHeadline(row.summaryJson, suiteId);
    if (row === null || h === null) continue;
    if (best === null || row.startedAt > best.row.startedAt) best = { row, h };
  }
  if (best === null) return null;
  const { row, h } = best;
  return {
    suiteId,
    runId: row.runId,
    trigger: row.trigger,
    startedAt: row.startedAt,
    pass1: h.pass1,
    ci95: h.ci95,
    tasks: h.tasks,
    flakyTasks: h.flakyTasks ?? 0,
    alert: runAlert(reader, row.runId, suiteId),
  };
}

/** How long ago a run started; 0 for a run stamped after `now` (clock skew). `ethos status` and `evalSuite.list` both use it. */
export function runAgeMs(startedAt: number, now: number): number {
  return Math.max(0, now - startedAt);
}

export interface EvalSuiteOverview extends EvalSuiteListing {
  latest: (EvalScheduledRun & { ageMs: number }) | null;
  taskCounts: EvalTaskCounts;
}

/** `evalSuite.list`: every suite with its latest scheduled run; `reader` null = no `evals.db`. */
export function evalSuiteOverview(
  reader: EvalSuiteReader | null,
  suites: readonly EvalSuiteListing[],
  now: number,
): EvalSuiteOverview[] {
  return suites.map((s) => {
    if (reader === null) return { ...s, latest: null, taskCounts: { ...NO_TASK_COUNTS } };
    const latest = latestScheduledRun(reader, s.suiteId);
    return {
      ...s,
      latest: latest === null ? null : { ...latest, ageMs: runAgeMs(latest.startedAt, now) },
      taskCounts: suiteTaskCounts(reader, s.suiteId),
    };
  });
}

export interface EvalRunView {
  runId: string;
  trigger: RunRow['trigger'];
  status: RunRow['status'];
  startedAt: number;
  finishedAt: number | null;
  budgetUsd: number;
  spentUsd: number;
  plannedAttempts: number;
  fingerprintKey: string;
  /** From the stored summary; null when it is unreadable. */
  infraErrorRate: number | null;
  perSuite: SummaryScore[];
  alerts: EvalAlertView[];
}

/** `evalSuite.getRun`: one run's summary, its per-suite scores and its alerts; null when unknown. */
export function evalRunView(reader: EvalSuiteReader, runId: string): EvalRunView | null {
  const row = reader.run(runId);
  if (row === null) return null;
  return {
    runId: row.runId,
    trigger: row.trigger,
    status: row.status,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt ?? null,
    budgetUsd: row.budgetUsd,
    spentUsd: row.spentUsd,
    plannedAttempts: row.plannedAttempts,
    fingerprintKey: row.fingerprintKey,
    infraErrorRate: infraErrorRateOf(row.summaryJson),
    perSuite: parseSummaryScores(row.summaryJson),
    alerts: reader.alerts(runId).map(alertView),
  };
}

function infraErrorRateOf(summaryJson: string | undefined): number | null {
  if (summaryJson === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(summaryJson);
    if (typeof parsed !== 'object' || parsed === null || !('infraErrorRate' in parsed)) return null;
    return typeof parsed.infraErrorRate === 'number' ? parsed.infraErrorRate : null;
  } catch {
    return null;
  }
}

/**
 * U14: an operator-started run (`ethos eval suite run`, the web
 * `evalSuite.start`) compared with each suite's last valid weekly run, the D11
 * rule `analyzeRun` applies, over a reader: it writes no alert row and no task
 * status (R17). `[]` with no `evals.db`.
 */
export function previewRunRegression(
  open: () => Promise<EvalSuiteReader | null>,
  runId: string,
): Promise<RegressionPreview[]> {
  return withEvalReader(
    open,
    (reader) => previewRegression(runId, { store: reader }),
    () => [],
  );
}

/** The U14 verdict both surfaces print for one suite. */
export function regressionVerdict(p: RegressionPreview): string {
  if (p.paired === null) return 'no weekly baseline yet';
  return p.severity === null ? 'no regression' : `would alert (${p.severity})`;
}

/** D20 exit 2: a run whose numbers cannot be trusted (failed, invalid, or an invalid suite). */
export function runIsInvalid(summary: {
  status: string;
  perSuite: readonly { status: string }[];
}): boolean {
  return (
    summary.status === 'invalid' ||
    summary.status === 'failed' ||
    summary.perSuite.some((s) => s.status === 'invalid')
  );
}
