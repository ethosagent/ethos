import { z } from 'zod';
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
