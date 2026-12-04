import { z } from 'zod';
import { clusteredBootstrap, wilson } from './stats';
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
    runSeed: nonEmpty.optional(),
  })
  .passthrough();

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
  taskId: string;
  outcome: AttemptOutcome;
}

export interface PublishableReport {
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

// Planned set: when `spec.taskIds` is present every listed id needs ≥1 attempt;
// otherwise the set is the distinct task ids seen in attempts.
function plannedTaskIds(run: PublishableRun, attempts: readonly PublishableAttempt[]): Set<string> {
  const taskIds = parsedSpec(run)?.taskIds;
  if (taskIds !== undefined && taskIds.length > 0) {
    return new Set(taskIds);
  }
  return new Set(attempts.map((a) => a.taskId));
}

const BOOTSTRAP_RESAMPLES = 10_000;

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

/**
 * D9: infra_error attempts leave the denominator; pass@1 is the mean over
 * tasks of per-task c/n. Wilson when every scored task has exactly one
 * attempt, else the task-clustered bootstrap seeded from the run.
 */
function scoreAttempts(
  run: PublishableRun,
  attempts: readonly PublishableAttempt[],
): { pass1: number; ci95: [number, number] } {
  const perTask = new Map<string, { c: number; n: number }>();
  for (const a of attempts) {
    if (a.outcome === 'infra_error') continue;
    const cell = perTask.get(a.taskId) ?? { c: 0, n: 0 };
    cell.n += 1;
    if (a.outcome === 'pass') cell.c += 1;
    perTask.set(a.taskId, cell);
  }
  const cells = [...perTask.values()];
  if (cells.length === 0) {
    return { pass1: Number.NaN, ci95: [Number.NaN, Number.NaN] };
  }
  const pass1 = cells.reduce((sum, t) => sum + t.c / t.n, 0) / cells.length;
  if (cells.every((t) => t.n === 1)) {
    const passes = cells.reduce((sum, t) => sum + t.c, 0);
    return { pass1, ci95: wilson(passes, cells.length) };
  }
  return {
    pass1,
    ci95: clusteredBootstrap(cells, { resamples: BOOTSTRAP_RESAMPLES, seed: bootstrapSeed(run) }),
  };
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

export function publishableReport(
  run: PublishableRun,
  attempts: readonly PublishableAttempt[],
): PublishableReportResult {
  const attemptCount = attempts.length;
  if (!runIsValid(run, attemptCount)) {
    return {
      ok: false,
      cause: `run status is not valid (status=${run.status}, attempts=${attemptCount}/${run.plannedAttempts})`,
      action:
        'Complete the run with status completed or budget_stopped and at least 80% coverage before publishing.',
    };
  }

  if (attemptCount === 0) {
    return {
      ok: false,
      cause: 'run has no attempts',
      action: 'Record at least one attempt before publishing.',
    };
  }

  const planned = plannedTaskIds(run, attempts);
  for (const taskId of planned) {
    if (!attempts.some((a) => a.taskId === taskId)) {
      return {
        ok: false,
        cause: `planned task "${taskId}" has no attempt`,
        action: 'Finish every task in the planned set before publishing.',
      };
    }
  }

  const rate = infraErrorRate(attempts);
  if (!Number.isFinite(rate) || rate > 0.05) {
    return {
      ok: false,
      cause: `infra error rate ${Number.isFinite(rate) ? rate.toFixed(4) : 'n/a'} exceeds 0.05`,
      action: 'Re-run with infra failures below 5% before publishing numbers.',
    };
  }

  let fingerprintRaw: unknown;
  try {
    fingerprintRaw = JSON.parse(run.fingerprintJson);
  } catch {
    return {
      ok: false,
      cause: 'run fingerprint is not valid JSON',
      action: 'Re-run with a complete config fingerprint (D13).',
    };
  }

  const fingerprint = PublishableFingerprintSchema.safeParse(fingerprintRaw);
  if (!fingerprint.success) {
    return fingerprintRefusal(fingerprint);
  }

  const { pass1, ci95 } = scoreAttempts(run, attempts);

  return {
    ok: true,
    report: {
      adapterVersion: fingerprint.data.adapterVersion,
      datasetRevision: fingerprint.data.datasetRevision,
      model: fingerprint.data.model,
      provider: fingerprint.data.provider,
      ethosVersion: fingerprint.data.ethosVersion,
      attempts: attemptCount,
      pass1,
      ci95,
      infraErrorRate: rate,
    },
  };
}
