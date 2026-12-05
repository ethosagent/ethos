// plan 02, F1 — `analyzeRun`: turns a stored run into task statuses (D10),
// regression alerts (D11) and split scores (D9), one suite at a time (R11).
// The decisions are pure functions; `analyzeRun` is the thin writer and the
// ONLY caller of `upsertTaskStatus` and `insertAlert` (single owner, pinned by
// eval-store `__tests__/single-owner.test.ts`). Behaviour pinned by
// `__tests__/analyze.test.ts`.

import { canonicalJson } from './fingerprint';
import { pass1WithCi } from './score';
import { pairedDiff } from './stats';
import type { EvalSplit } from './suite/split';
import type { AttemptOutcome } from './suite-runner';

/** D10: flaky when attempts disagree in ≥ 2 of the last 4 valid weekly runs under one key. */
export const FLAKY_WINDOW = 4;
export const FLAKY_MIN_DISAGREEMENTS = 2;
/** D10: a flaky task returns after 4 consistent weekly runs. */
export const FLAKY_RESTORE_RUNS = 4;
/** D10: saturated = all attempts passed in the last 6 valid weekly runs across ≥ 2 models. */
export const SATURATED_WINDOW = 6;
export const SATURATED_MIN_MODELS = 2;
/** D11: soft alert at a paired delta ≤ −3 points with the 95% upper bound < 0. */
export const SOFT_ALERT_DELTA = -0.03;
/** D11: hard alert at a paired delta ≤ −10 points, whatever the CI. */
export const HARD_ALERT_DELTA = -0.1;
/** Alerts name at most this many categories (D11, "moved the most"). */
export const ALERT_CATEGORIES = 3;
/** Float slack on the alert thresholds, so −3 points computed as 9/300 still counts. */
const THRESHOLD_EPSILON = 1e-9;
/** Weekly runs read per suite: enough to find the analyzed run plus its 6-run window. */
const WEEKLY_FETCH = 64;

export type AnalysisTaskStatus = 'active' | 'flaky' | 'saturated' | 'retired';
export type AnalysisTrigger = 'cli' | 'nightly' | 'weekly' | 'monthly' | 'api';

/** The run columns analyzeRun reads; eval-store's `EvalRunRow` satisfies it. */
export interface AnalysisRunRow {
  runId: string;
  trigger: AnalysisTrigger;
  startedAt: number;
  fingerprintJson: string;
  summaryJson?: string;
  /** Set by `recentRuns`: the suite's own fingerprint key (R11). */
  suiteFingerprintKey?: string;
}

export interface AnalysisAttemptRow {
  suiteId: string;
  taskId: string;
  split: EvalSplit;
  outcome: AttemptOutcome;
}

export interface AnalysisTaskStatusRow {
  taskId: string;
  status: AnalysisTaskStatus;
  reason: string;
  since: number;
  updatedAt: number;
}

export interface AnalysisAlertRow {
  alertId: string;
  runId: string;
  baselineRunId: string;
  suiteId: string;
  severity: 'soft' | 'hard';
  delta: number;
  ciLow: number;
  ciHigh: number;
  changedJson: string;
  createdAt: number;
}

/**
 * The store port analyzeRun needs. eval-harness never imports eval-store;
 * wiring passes a `SQLiteEvalStore`, which satisfies it structurally.
 */
export interface AnalysisStore {
  run(runId: string): AnalysisRunRow | null;
  attempts(runId: string): AnalysisAttemptRow[];
  /** Runs valid for `suiteId` (R11), newest first, with `suiteFingerprintKey` set. */
  recentRuns(
    suiteId: string,
    opts: { status: 'valid'; trigger?: AnalysisTrigger; limit: number },
  ): AnalysisRunRow[];
  taskStatus(taskId: string): AnalysisTaskStatusRow | null;
  upsertTaskStatus(row: AnalysisTaskStatusRow): void;
  insertAlert(row: AnalysisAlertRow): void;
}

export interface AnalyzeDeps {
  store: AnalysisStore;
  now: () => number;
}

export interface SplitScore {
  tasks: number;
  pass1: number;
  ci95: [number, number];
}

/** D9: train and held-out scored separately, plus combined; `null` for a split with no task. */
export interface SplitScores {
  train: SplitScore | null;
  heldout: SplitScore | null;
  all: SplitScore | null;
}

export interface TaskStatusChange {
  taskId: string;
  from: AnalysisTaskStatus;
  to: AnalysisTaskStatus;
  reason: string;
}

export interface PairedResult {
  tasks: number;
  delta: number;
  ci95: [number, number];
}

export interface CategoryMove {
  category: string;
  tasks: number;
  delta: number;
}

export interface AlertDecision extends PairedResult {
  severity: 'soft' | 'hard';
  baselineRunId: string;
  /** D13 fields that differ between the baseline's and this run's suite fingerprint. */
  changed: string[];
  categories: CategoryMove[];
}

export interface SuiteAnalysis {
  suiteId: string;
  status: 'valid' | 'invalid';
  /** Headline scores, flaky and retired tasks excluded; `null` for an invalid suite. Computed on first read. */
  scores: SplitScores | null;
  /** Tasks of this run whose status is flaky (reported in their own column, D10). */
  flaky: string[];
  statusChanges: TaskStatusChange[];
  /** The paired comparison against the baseline; `null` without a baseline. */
  paired: PairedResult | null;
  alert: AlertDecision | null;
}

export interface RunAnalysis {
  runId: string;
  suites: SuiteAnalysis[];
}

export type Consistency = 'agree' | 'disagree' | 'absent';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** R11: per-suite validity from `summary_json.perSuite`; any invalid entry makes the suite invalid. */
function suiteVerdicts(summaryJson: string | undefined): Map<string, 'valid' | 'invalid'> {
  const out = new Map<string, 'valid' | 'invalid'>();
  const parsed = parseJson(summaryJson);
  if (!isRecord(parsed) || !Array.isArray(parsed.perSuite)) return out;
  for (const entry of parsed.perSuite) {
    if (!isRecord(entry) || typeof entry.suiteId !== 'string') continue;
    if (entry.status !== 'valid' && entry.status !== 'invalid') continue;
    if (out.get(entry.suiteId) === 'invalid') continue;
    out.set(entry.suiteId, entry.status);
  }
  return out;
}

/** One suite's D13 fingerprint from a run's `fingerprint_json` (`RunFingerprint`). */
function suiteFingerprint(run: AnalysisRunRow, suiteId: string): Record<string, unknown> | null {
  const parsed = parseJson(run.fingerprintJson);
  if (!isRecord(parsed) || !isRecord(parsed.suites)) return null;
  const suite = parsed.suites[suiteId];
  return isRecord(suite) ? suite : null;
}

/** "Model fingerprint" for D10 saturation: provider and model of the suite fingerprint. */
function modelOf(run: AnalysisRunRow, suiteId: string): string {
  const fp = suiteFingerprint(run, suiteId);
  return `${String(fp?.provider ?? '?')}/${String(fp?.model ?? '?')}`;
}

/** D13: the fingerprint fields whose values differ, sorted. */
export function changedFields(
  a: object | null | undefined,
  b: object | null | undefined,
): string[] {
  const before = new Map<string, unknown>(Object.entries(a ?? {}));
  const after = new Map<string, unknown>(Object.entries(b ?? {}));
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys]
    .filter((k) => canonicalJson(before.get(k)) !== canonicalJson(after.get(k)))
    .sort(codeUnitCompare);
}

/** D11: hard at delta ≤ −10 points; soft at delta ≤ −3 points with the CI upper bound < 0. */
export function regressionSeverity(diff: PairedResult): 'soft' | 'hard' | null {
  if (diff.tasks === 0) return null;
  if (diff.delta <= HARD_ALERT_DELTA + THRESHOLD_EPSILON) return 'hard';
  if (diff.ci95[1] < 0 && diff.delta <= SOFT_ALERT_DELTA + THRESHOLD_EPSILON) return 'soft';
  return null;
}

/** Per-task (passes, scored attempts); `infra_error` excluded (D10). */
function taskCells(attempts: readonly AnalysisAttemptRow[]): Map<string, { c: number; n: number }> {
  const cells = new Map<string, { c: number; n: number }>();
  for (const a of attempts) {
    if (a.outcome === 'infra_error') continue;
    const cell = cells.get(a.taskId) ?? { c: 0, n: 0 };
    cell.n += 1;
    if (a.outcome === 'pass') cell.c += 1;
    cells.set(a.taskId, cell);
  }
  return cells;
}

function taskRates(attempts: readonly AnalysisAttemptRow[]): Map<string, number> {
  const rates = new Map<string, number>();
  for (const [taskId, cell] of taskCells(attempts)) rates.set(taskId, cell.c / cell.n);
  return rates;
}

/** Two or more scored attempts that do not all agree; fewer than two cannot disagree. */
function consistencyOf(cell: { c: number; n: number } | undefined): Consistency {
  if (cell === undefined || cell.n < 2) return 'absent';
  return cell.c === 0 || cell.c === cell.n ? 'agree' : 'disagree';
}

/**
 * D10 status rules for one task. `sameKey`: its consistency in the last ≤ 4
 * valid weekly runs under the analyzed run's suite key, newest first.
 * `window`: the last ≤ 6 valid weekly runs, newest first.
 */
export function nextTaskStatus(input: {
  current: AnalysisTaskStatus | undefined;
  sameKey: readonly Consistency[];
  window: ReadonlyArray<{ allPass: boolean; model: string }>;
}): { status: AnalysisTaskStatus; reason: string } {
  const current = input.current ?? 'active';
  if (current === 'retired') return { status: 'retired', reason: 'retired' };
  const recent = input.sameKey.slice(0, FLAKY_WINDOW);
  const disagreements = recent.filter((c) => c === 'disagree').length;
  if (current === 'flaky') {
    const restore = recent.slice(0, FLAKY_RESTORE_RUNS);
    const consistent = restore.length === FLAKY_RESTORE_RUNS && restore.every((c) => c === 'agree');
    if (!consistent) return { status: 'flaky', reason: 'not yet consistent in 4 weekly runs' };
  } else if (disagreements >= FLAKY_MIN_DISAGREEMENTS) {
    return {
      status: 'flaky',
      reason: `attempts disagreed in ${disagreements} of the last ${recent.length} valid weekly runs under one fingerprint`,
    };
  }
  const window = input.window.slice(0, SATURATED_WINDOW);
  const models = new Set(window.map((w) => w.model));
  if (
    window.length === SATURATED_WINDOW &&
    window.every((w) => w.allPass) &&
    models.size >= SATURATED_MIN_MODELS
  ) {
    return {
      status: 'saturated',
      reason: `passed every attempt of the last ${SATURATED_WINDOW} valid weekly runs across ${models.size} models`,
    };
  }
  if (current === 'flaky') {
    return {
      status: 'active',
      reason: `attempts agreed in the last ${FLAKY_RESTORE_RUNS} valid weekly runs`,
    };
  }
  if (current === 'saturated') {
    return {
      status: 'active',
      reason: 'no longer passes every attempt of the last 6 weekly runs on 2+ models',
    };
  }
  return { status: 'active', reason: 'active' };
}

function scoreOf(attempts: readonly AnalysisAttemptRow[], seed: string): SplitScore | null {
  const tasks = taskCells(attempts).size;
  if (tasks === 0) return null;
  const { pass1, ci95 } = pass1WithCi(attempts, seed);
  return { tasks, pass1, ci95 };
}

/** D9: train and held-out separately, plus combined. */
export function splitScores(attempts: readonly AnalysisAttemptRow[], seed: string): SplitScores {
  return {
    train: scoreOf(
      attempts.filter((a) => a.split === 'train'),
      seed,
    ),
    heldout: scoreOf(
      attempts.filter((a) => a.split === 'heldout'),
      seed,
    ),
    all: scoreOf(attempts, seed),
  };
}

/** `<personality>/<category>/<slug>` (EvalTaskSchema) → category. */
function categoryOfTask(taskId: string): string {
  return taskId.split('/')[1] ?? 'uncategorized';
}

/** D11: the categories whose paired mean dropped the most, worst first. */
export function categoryMoves(
  baseline: ReadonlyMap<string, number>,
  current: ReadonlyMap<string, number>,
): CategoryMove[] {
  const sums = new Map<string, { sum: number; tasks: number }>();
  for (const [taskId, before] of baseline) {
    const after = current.get(taskId);
    if (after === undefined) continue;
    const category = categoryOfTask(taskId);
    const acc = sums.get(category) ?? { sum: 0, tasks: 0 };
    acc.sum += after - before;
    acc.tasks += 1;
    sums.set(category, acc);
  }
  return [...sums]
    .map(([category, acc]) => ({ category, tasks: acc.tasks, delta: acc.sum / acc.tasks }))
    .filter((m) => m.delta < 0)
    .sort((a, b) => a.delta - b.delta || codeUnitCompare(a.category, b.category))
    .slice(0, ALERT_CATEGORIES);
}

function withoutTasks(
  rates: ReadonlyMap<string, number>,
  excluded: ReadonlySet<string>,
): Map<string, number> {
  return new Map([...rates].filter(([taskId]) => !excluded.has(taskId)));
}

/** D10 for every task of the analyzed weekly run; writes only transitions. */
function updateStatuses(
  deps: AnalyzeDeps,
  suiteId: string,
  window: readonly AnalysisRunRow[],
  taskIds: readonly string[],
): TaskStatusChange[] {
  const current = window[0];
  if (current === undefined) return [];
  const cellsByRun = new Map<string, Map<string, { c: number; n: number }>>();
  const cellsOf = (run: AnalysisRunRow) => {
    const cached = cellsByRun.get(run.runId);
    if (cached) return cached;
    const cells = taskCells(deps.store.attempts(run.runId).filter((a) => a.suiteId === suiteId));
    cellsByRun.set(run.runId, cells);
    return cells;
  };
  const sameKeyRuns = window
    .filter((r) => r.suiteFingerprintKey === current.suiteFingerprintKey)
    .slice(0, FLAKY_WINDOW);
  const saturationRuns = window.slice(0, SATURATED_WINDOW);
  const now = deps.now();
  const changes: TaskStatusChange[] = [];
  for (const taskId of taskIds) {
    const from = deps.store.taskStatus(taskId)?.status ?? 'active';
    const next = nextTaskStatus({
      current: from,
      sameKey: sameKeyRuns.map((r) => consistencyOf(cellsOf(r).get(taskId))),
      window: saturationRuns.map((r) => {
        const cell = cellsOf(r).get(taskId);
        return { allPass: cell !== undefined && cell.c === cell.n, model: modelOf(r, suiteId) };
      }),
    });
    if (next.status === from) continue;
    deps.store.upsertTaskStatus({
      taskId,
      status: next.status,
      reason: next.reason,
      since: now,
      updatedAt: now,
    });
    changes.push({ taskId, from, to: next.status, reason: next.reason });
  }
  return changes;
}

function invalidSuite(suiteId: string): SuiteAnalysis {
  return {
    suiteId,
    status: 'invalid',
    scores: null,
    flaky: [],
    statusChanges: [],
    paired: null,
    alert: null,
  };
}

/** `pairedDiff` with both pass rates over the shared tasks (U7). */
export type PairedComparison = PairedResult & { before: number; now: number };

interface BaselineComparison {
  baseline: AnalysisRunRow;
  paired: PairedComparison;
  severity: 'soft' | 'hard' | null;
  changed: string[];
  baseFp: Record<string, unknown> | null;
  curFp: Record<string, unknown> | null;
  baseRates: Map<string, number>;
  curRates: Map<string, number>;
}

/**
 * D11, read only: the paired diff of `run` against the last valid weekly run
 * of `suiteId` before it (flaky and retired tasks left out) and the severity
 * `regressionSeverity` gives it. `null` without a baseline. Shared by
 * `analyzeRun` (which then writes) and `previewRegression` (which never does).
 */
function compareWithBaseline(
  store: Pick<AnalysisStore, 'attempts'>,
  run: AnalysisRunRow,
  suiteId: string,
  own: readonly AnalysisAttemptRow[],
  excluded: ReadonlySet<string>,
  opts: { weekly: readonly AnalysisRunRow[]; index: number; seed: string },
): BaselineComparison | null {
  const { weekly, index } = opts;
  // D11: the baseline is the last valid weekly run of this suite before this one.
  const baseline =
    index >= 0
      ? weekly[index + 1]
      : weekly.find((r) => r.runId !== run.runId && r.startedAt <= run.startedAt);
  if (baseline === undefined) return null;
  const baseRates = withoutTasks(
    taskRates(store.attempts(baseline.runId).filter((a) => a.suiteId === suiteId)),
    excluded,
  );
  const curRates = withoutTasks(taskRates(own), excluded);
  const paired = pairedDiff(baseRates, curRates, opts.seed);
  const baseFp = suiteFingerprint(baseline, suiteId);
  const curFp = suiteFingerprint(run, suiteId);
  return {
    baseline,
    paired,
    severity: regressionSeverity(paired),
    changed: changedFields(baseFp, curFp),
    baseFp,
    curFp,
    baseRates,
    curRates,
  };
}

function analyzeSuite(run: AnalysisRunRow, suiteId: string, deps: AnalyzeDeps): SuiteAnalysis {
  const { store } = deps;
  const seed = `${run.runId}:${suiteId}`;
  const own = store.attempts(run.runId).filter((a) => a.suiteId === suiteId);
  const taskIds = [...new Set(own.map((a) => a.taskId))].sort(codeUnitCompare);
  const weekly = store.recentRuns(suiteId, {
    status: 'valid',
    trigger: 'weekly',
    limit: WEEKLY_FETCH,
  });
  const index = weekly.findIndex((r) => r.runId === run.runId);

  // D10 rules are defined over weekly runs: only a weekly run moves a status.
  const statusChanges =
    run.trigger === 'weekly' && index >= 0
      ? updateStatuses(deps, suiteId, weekly.slice(index), taskIds)
      : [];

  const flaky = taskIds.filter((id) => store.taskStatus(id)?.status === 'flaky');
  const excluded = excludedTasks(store, own);
  const headline = own.filter((a) => !excluded.has(a.taskId));
  // The split scores (three 10k-resample bootstraps) are computed on first
  // read only: no production caller reads them (final review M3).
  let cached: SplitScores | undefined;
  const valid = (paired: PairedResult | null, alert: AlertDecision | null): SuiteAnalysis => ({
    suiteId,
    status: 'valid',
    get scores(): SplitScores {
      cached ??= splitScores(headline, seed);
      return cached;
    },
    flaky,
    statusChanges,
    paired,
    alert,
  });

  // R17: only the scheduled runs (D11) are compared and alerted on; an ad hoc
  // cli/api run (say, with --model) is scored but never writes an alert.
  if (run.trigger !== 'nightly' && run.trigger !== 'weekly') {
    return valid(null, null);
  }

  const comparison = compareWithBaseline(store, run, suiteId, own, excluded, {
    weekly,
    index,
    seed,
  });
  if (comparison === null) {
    return valid(null, null);
  }
  const { baseline, paired, severity, changed, baseFp, curFp, baseRates, curRates } = comparison;
  if (severity === null) {
    return valid(paired, null);
  }

  const categories = categoryMoves(baseRates, curRates);
  const alert: AlertDecision = {
    ...paired,
    severity,
    baselineRunId: baseline.runId,
    changed,
    categories,
  };
  store.insertAlert({
    alertId: `${run.runId}--${suiteId}`,
    runId: run.runId,
    baselineRunId: baseline.runId,
    suiteId,
    severity,
    delta: paired.delta,
    ciLow: paired.ci95[0],
    ciHigh: paired.ci95[1],
    changedJson: canonicalJson({
      changed,
      from: Object.fromEntries(changed.map((k) => [k, baseFp?.[k] ?? null])),
      to: Object.fromEntries(changed.map((k) => [k, curFp?.[k] ?? null])),
      categories,
      // U7: both pass rates over the paired task set, so the channel text's
      // `before → now` subtracts to `delta`.
      shared: { tasks: paired.tasks, before: paired.before, now: paired.now },
    }),
    createdAt: deps.now(),
  });
  return valid(paired, alert);
}

/**
 * Analyze a finished run, suite by suite (R11): an invalid suite gets no
 * status change and no alert. A weekly run updates task statuses (D10);
 * every valid suite of a nightly or weekly run (never cli/api, R17) with a
 * weekly baseline is compared to it (D11) and an alert row is written when
 * the rule fires. Idempotent: the alert id is
 * `<runId>--<suiteId>` and statuses are written only on a transition.
 * A run without per-suite verdicts in `summary_json` yields no suite.
 */
export function analyzeRun(runId: string, deps: AnalyzeDeps): RunAnalysis {
  const run = deps.store.run(runId);
  if (run === null) return { runId, suites: [] };
  const suites: SuiteAnalysis[] = [];
  for (const [suiteId, status] of suiteVerdicts(run.summaryJson)) {
    suites.push(status === 'invalid' ? invalidSuite(suiteId) : analyzeSuite(run, suiteId, deps));
  }
  return { runId, suites };
}

/** D10: the tasks of `attempts` whose status keeps them out of scores and comparisons. */
function excludedTasks(
  store: Pick<AnalysisStore, 'taskStatus'>,
  attempts: readonly AnalysisAttemptRow[],
): Set<string> {
  return new Set(
    [...new Set(attempts.map((a) => a.taskId))].filter((id) => {
      const status = store.taskStatus(id)?.status;
      return status === 'flaky' || status === 'retired';
    }),
  );
}

/** The read side of `AnalysisStore`: `previewRegression` cannot write (U14). */
export type AnalysisReader = Pick<AnalysisStore, 'run' | 'attempts' | 'recentRuns' | 'taskStatus'>;

/** One suite's would-be D11 verdict (U14). `baselineRunId` and `paired` are null without a baseline. */
export interface RegressionPreview {
  suiteId: string;
  baselineRunId: string | null;
  paired: PairedComparison | null;
  severity: 'soft' | 'hard' | null;
  changed: string[];
}

/**
 * U14: what `analyzeRun`'s D11 rule would decide for every valid suite of
 * `runId` against that suite's last valid weekly run, whatever the run's
 * trigger, so an ad hoc `ethos eval suite run` can say "would alert". The
 * same `compareWithBaseline` as `analyzeRun`, over a reader with no writer:
 * it writes no alert and no task status (R17 stands; analyzeRun stays the
 * only writer, pinned by eval-store `__tests__/single-owner.test.ts`).
 */
export function previewRegression(
  runId: string,
  deps: { store: AnalysisReader },
): RegressionPreview[] {
  const { store } = deps;
  const run = store.run(runId);
  if (run === null) return [];
  const out: RegressionPreview[] = [];
  for (const [suiteId, status] of suiteVerdicts(run.summaryJson)) {
    if (status !== 'valid') continue;
    const own = store.attempts(run.runId).filter((a) => a.suiteId === suiteId);
    const excluded = excludedTasks(store, own);
    const weekly = store.recentRuns(suiteId, {
      status: 'valid',
      trigger: 'weekly',
      limit: WEEKLY_FETCH,
    });
    const comparison = compareWithBaseline(store, run, suiteId, own, excluded, {
      weekly,
      index: weekly.findIndex((r) => r.runId === run.runId),
      seed: `${run.runId}:${suiteId}`,
    });
    out.push(
      comparison === null
        ? { suiteId, baselineRunId: null, paired: null, severity: null, changed: [] }
        : {
            suiteId,
            baselineRunId: comparison.baseline.runId,
            paired: comparison.paired,
            severity: comparison.severity,
            changed: comparison.changed,
          },
    );
  }
  return out;
}

/** One suite of `compareRuns`: run B minus run A over their shared tasks. */
export interface RunComparison {
  suiteId: string;
  paired: PairedComparison;
  /** D13 fields that differ between run A's and run B's suite fingerprint. */
  changed: string[];
}

/**
 * `ethos eval compare`: per suite both runs scored, the paired diff B − A over
 * the shared tasks (flaky and retired tasks left out, as in D11) and the
 * fingerprint fields that changed. Read only. `null` when either run is missing.
 */
export function compareRuns(
  runA: string,
  runB: string,
  deps: { store: Pick<AnalysisReader, 'run' | 'attempts' | 'taskStatus'> },
): RunComparison[] | null {
  const { store } = deps;
  const a = store.run(runA);
  const b = store.run(runB);
  if (a === null || b === null) return null;
  const attemptsA = store.attempts(runA);
  const attemptsB = store.attempts(runB);
  const suitesB = new Set(attemptsB.map((r) => r.suiteId));
  const suites = [...new Set(attemptsA.map((r) => r.suiteId))]
    .filter((id) => suitesB.has(id))
    .sort(codeUnitCompare);
  return suites.map((suiteId) => {
    const ownA = attemptsA.filter((r) => r.suiteId === suiteId);
    const ownB = attemptsB.filter((r) => r.suiteId === suiteId);
    const excluded = excludedTasks(store, [...ownA, ...ownB]);
    return {
      suiteId,
      paired: pairedDiff(
        withoutTasks(taskRates(ownA), excluded),
        withoutTasks(taskRates(ownB), excluded),
        `${runA}:${runB}:${suiteId}`,
      ),
      changed: suiteFingerprintChanges(a, b, suiteId),
    };
  });
}

/**
 * D13: the fields of `suiteId`'s fingerprint that differ between two runs —
 * what `compareRuns` reports and what the trend marks at a config change.
 */
export function suiteFingerprintChanges(
  older: AnalysisRunRow,
  newer: AnalysisRunRow,
  suiteId: string,
): string[] {
  return changedFields(suiteFingerprint(older, suiteId), suiteFingerprint(newer, suiteId));
}
