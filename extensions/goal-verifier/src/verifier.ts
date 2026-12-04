// createGoalVerifier: verifies one goal attempt against its LOCKED checks (decisions D3, D5, D7, D8).
//
// Single owner of verification verdicts (global-constraints "Single owners"): `GoalRunner.judgeAttempt` is the
// one caller of `verify`. This module never writes goal status; it appends evidence rows, the `lock_violation`
// event, and returns a verdict whose `decision` the runner maps.
//
// Guarantees and their enforcers (rule 12):
//   - a tampered lock, goal text or locked-file blob never completes a goal ........ `verifyLock` + `stageLocked`
//       -> `lock_violation` event and `decision: 'review'`; pinned by verifier.test.ts "R2 tampered payload",
//       "R2 tampered locked-file blob", "goal text drift".
//   - the first checks_locked event decides, not the latest ........................ `firstLockedSha`; pinned by
//       "a later forged checks_locked event does not replace the first".
//   - the baseline listing is runner-produced and content-addressed ................ `captureBaseline` stores it with
//       `EvidenceStore.putLockedFile` (criterion `WORKSPACE_BASELINE`) and `verify` reads it back through
//       `EvidenceStore.read` (re-hashed); a mismatch is a `lock_violation`. The worker never supplies it. Pinned by
//       "baseline is stored once and read back", "a tampered baseline row is a lock violation".
//   - a diff that cannot be computed is never "no changes" ............................ `inspect` maps every
//       SandboxInspectionError / non-Inspection throw; pinned by "diff failure is unverifiable".
//   - setup causes map by P21: workspace -> FAIL, limit|infra -> unverifiable ......... `mapRun`; pinned by "P21 ..." cases.
//   - a truncated stream never satisfies a matcher ................................... `evaluateMatcher(..., {truncated})`
//       called in `mapRun`; pinned by "truncated stdout fails not_contains".
//   - a junit report that is missing or does not parse is unverifiable ............... `mapRun` before `judgeTestReport`;
//       pinned by "missing junit", "unparseable junit".
//   - worker-added or changed test infrastructure parks the attempt ................... `detectTestInfraChanges` ->
//       flag `test_infra_changed` -> `buildVerdict` review; .git paths do not trip it. Pinned by "R6 conftest added",
//       "R6 locked test edited", "git noise is not test infra changed".
//   - a worker-only claim is never proof ............................................. `buildVerdict` gets ONLY the rows
//       this call created (`ctx.rows`), so the "evidence scoped to this goal and attempt" obligation of
//       buildVerdict is enforced here; pinned by "evidence map holds only this attempt".
//   - a rubric `pass` has a judge row ................................................ `judgeItem` appends the persisted
//       `judge_rationale` row id; pinned by "converged with a panel".
//   - the wall clock is bounded ....................................................... `maxVerifySec` timer chained to the
//       run's signal; pinned by "maxVerifySec exhaustion".
//   - a caller abort is never a verdict ............................................... `verify` throws `VerifyAbortedError`
//       when the run's own signal fired; pinned by "caller abort throws".
//
// Limitations (no enforcer):
//   - The baseline listing is stored raw (path, mode, size and digest of every path, `.git` included) as ONE blob
//     capped at the per-goal evidence budget (32 MiB, ~250k paths). A larger tree makes `captureBaseline` throw and
//     the runner fails the goal ("Baseline capture failed") rather than verify without a baseline.
//   - A `test` check whose report is missing is unverifiable even when the test command itself exited non-zero (a
//     compile error): the goal parks for review rather than retrying (carry B3).
//   - package.json script changes are read from the diff text (no baseline copy of the file); see
//     `packageJsonScriptDiffs`.
//   - A secret that is not a valid identifier is scrubbed under a sanitised label in evidence.
import type { safeFetch } from '@ethosagent/safety-network';
import type {
  ApprovalTier,
  CheckStrength,
  EvidenceKind,
  EvidenceRow,
  ExecutableCheck,
  Goal,
  GoalCheckLock,
  GoalStore,
  GoalVerificationStore,
  Logger,
  RubricItem,
  SecretsResolver,
  Verdict,
  VerificationLevel,
} from '@ethosagent/types';
import { z } from 'zod';
import { sha256Hex } from './canonical';
import { SandboxInspectionError } from './docker-sandbox';
import { type EvidenceStore, WORKSPACE_BASELINE } from './evidence-store';
import { runHttpCheck } from './http-check';
import { type JUnitSummary, judgeTestReport, parseJUnit } from './junit';
import { LockViolationError, verifyLock } from './lock';
import { evaluateMatcher } from './matcher';
import type { JudgeInput, JudgePanel } from './panel';
import { evaluateApproval } from './review-service';
import type { CheckRunPlan, CheckRunResult, CheckSandbox } from './sandbox';
import { checkStrength, DEFAULT_TIMEOUT_SEC } from './spec';
import { compileSqlCheck, SQL_DSN_ENV } from './sql-check';
import { detectTestInfraChanges, packageJsonScriptDiffs } from './test-infra';
import { buildVerdict, type CheckOutcome, type RubricOutcome } from './verdict';

// ---- the port, declared structurally (goal-runner's `GoalVerifierPort` is the same shape) ----

export type GoalVerifierSkipReason = 'small' | 'creator' | 'origin';

export type GoalVerifierApproval =
  | { outcome: 'park'; tier?: ApprovalTier; reason?: string }
  | { outcome: 'skip'; reason?: GoalVerifierSkipReason }
  | { outcome: 'auto_approve'; via: 'creator' | 'auto_t0' };

export interface GoalVerifierInput {
  goal: Goal;
  attemptN: number;
  output: string;
  summary?: string;
  signal: AbortSignal;
}

export type GoalVerifierResult = Verdict & {
  decision: 'converged' | 'retry' | 'review';
  reviewReason?: string;
  level?: VerificationLevel;
};

export interface GoalVerifier {
  needsApproval(goal: Goal): GoalVerifierApproval;
  autoLock(goal: Goal): Promise<boolean>;
  verify(i: GoalVerifierInput): Promise<GoalVerifierResult>;
  captureBaseline(goal: Goal): Promise<void>;
  approvedCheckDescriptions(goal: Goal): readonly string[];
}

export interface GoalVerifierDeps {
  store: GoalStore & GoalVerificationStore;
  sandbox: CheckSandbox;
  evidence: EvidenceStore;
  /** Null when no judge is configured: every rubric item is then `unverifiable`. */
  panel: JudgePanel | null;
  secrets: SecretsResolver;
  fetch: typeof safeFetch;
  /** Lock-on-approval and auto-lock live in the review service; the verifier only forwards. */
  review: { autoLock(goalId: string): Promise<boolean> };
  /** `goals.verifier.autoApprove`, read by `evaluateApproval` for `needsApproval`. */
  autoApprove: 'never' | 't0';
  /** The worker's workdir (fs-reach `workdir`). */
  workspaceFor(personalityId: string): string;
  /** posture !== host-local. */
  workerSandboxed(personalityId: string): boolean;
  mode: 'off' | 'optional' | 'required';
  smallGoalUsd: number;
  skipOrigins: ReadonlySet<string>;
  personalities: ReadonlySet<string> | 'all';
  images: { default: string; byDriver: Readonly<Record<string, string>> };
  maxVerifySec: number;
  logger: Logger;
}

/** The run's own signal fired (cancel, lease lost, shutdown): there is no verdict to give. */
export class VerifyAbortedError extends Error {
  readonly code = 'verify_aborted';
  constructor() {
    super('verify_aborted: the run was stopped while verifying');
    this.name = 'VerifyAbortedError';
  }
}

/** Total characters of evidence handed to one judge call (each block is tailed to 30k by the panel). */
export const MAX_JUDGE_EVIDENCE_CHARS = 90_000;
const FAILURE_TAIL_CHARS = 600;
const SECRET_REF = /^\$\{secrets:([A-Za-z0-9_./-]+)\}$/;

const BaselineSchema = z.object({
  v: z.literal(1),
  gitHead: z.string().nullable(),
  listing: z.string(),
});

type Cause = 'workspace' | 'limit' | 'infra';

interface Ctx {
  goal: Goal;
  attemptN: number;
  lock: GoalCheckLock;
  signal: AbortSignal;
  /** Rows THIS call created, the only evidence `buildVerdict` sees. */
  rows: Map<string, EvidenceRow>;
  expired: () => boolean;
}

interface CheckResult {
  outcome: CheckOutcome;
  /** Retry feedback for a failing check: description, reason and a redacted output tail. */
  gap?: string;
}

function sanitizeSecretLabel(name: string): string {
  const s = name.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 64);
  return /^[A-Za-z_]/.test(s) ? s : `_${s}`.slice(0, 64);
}

function causeOf(err: unknown): Cause {
  return err instanceof SandboxInspectionError ? err.setupCause : 'infra';
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function createGoalVerifier(deps: GoalVerifierDeps): GoalVerifier {
  const { store, sandbox, evidence } = deps;

  const lockedEventSha = (goalId: string): string | null => {
    const first = store.getEvents(goalId).find((e) => e.eventType === 'checks_locked');
    const sha = first?.payload.sha256;
    return typeof sha === 'string' ? sha : null;
  };

  // -------------------------------------------------------------------------------------------
  // approval
  // -------------------------------------------------------------------------------------------

  function needsApproval(goal: Goal): GoalVerifierApproval {
    // A lock already exists (restart, resume after approval): nothing is owed, nothing is recorded.
    if (store.getLock(goal.id)) return { outcome: 'skip' };
    if (deps.mode === 'off') return { outcome: 'skip' };
    if (deps.personalities !== 'all' && !deps.personalities.has(goal.personalityId)) {
      return { outcome: 'skip' };
    }
    if (deps.mode === 'optional') {
      if (goal.verify === false) return { outcome: 'skip', reason: 'creator' };
      if (
        goal.maxAttempts === 1 &&
        goal.maxCostUsd != null &&
        goal.maxCostUsd <= deps.smallGoalUsd
      ) {
        return { outcome: 'skip', reason: 'small' };
      }
      if (deps.skipOrigins.has(goal.origin)) return { outcome: 'skip', reason: 'origin' };
    }
    const draft = store.latestDraft(goal.id);
    if (!draft) {
      return {
        outcome: 'park',
        reason: 'No checks were drafted. Author the checks, or run the goal unverified.',
      };
    }
    const evaluation = evaluateApproval(draft, deps.autoApprove);
    if (evaluation.needs === 'creator') return { outcome: 'auto_approve', via: 'creator' };
    if (evaluation.needs === 'auto') return { outcome: 'auto_approve', via: 'auto_t0' };
    return { outcome: 'park', tier: evaluation.tier };
  }

  function approvedCheckDescriptions(goal: Goal): readonly string[] {
    const lock = store.getLock(goal.id);
    if (!lock) return [];
    return [
      ...lock.payload.spec.checks.map((c) => c.description),
      ...lock.payload.spec.rubric.map((r) => r.description),
    ];
  }

  // -------------------------------------------------------------------------------------------
  // baseline
  // -------------------------------------------------------------------------------------------

  async function captureBaseline(goal: Goal): Promise<void> {
    if (!store.getLock(goal.id)) return;
    if (baselineRow(goal.id)) return; // once: a second capture could only move the baseline
    const signal = new AbortController().signal;
    const m = await sandbox.manifest(deps.workspaceFor(goal.personalityId), signal);
    const text = JSON.stringify({ v: 1, gitHead: m.gitHead, listing: m.listing });
    await evidence.putLockedFile({
      goalId: goal.id,
      path: '(workspace baseline)',
      text,
      sha256: sha256Hex(text),
      criterionId: WORKSPACE_BASELINE,
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
  }

  /** The FIRST baseline row: appended rows can never override it. */
  function baselineRow(goalId: string): EvidenceRow | null {
    return (
      store
        .listEvidence(goalId, { criterionId: WORKSPACE_BASELINE })
        .find((r) => r.kind === 'baseline' && r.purgedAt === null) ?? null
    );
  }

  async function readBaseline(
    goalId: string,
  ): Promise<{ gitHead: string | null; listing: string } | 'missing'> {
    const row = baselineRow(goalId);
    if (!row) return 'missing';
    const read = await evidence.read(row, { operator: true });
    if (!('text' in read)) throw new LockViolationError(`workspace baseline: ${read.refused}`);
    let json: unknown;
    try {
      json = JSON.parse(read.text);
    } catch {
      throw new LockViolationError('workspace baseline is not valid JSON');
    }
    const parsed = BaselineSchema.safeParse(json);
    if (!parsed.success) throw new LockViolationError('workspace baseline has the wrong shape');
    return { gitHead: parsed.data.gitHead, listing: parsed.data.listing };
  }

  // -------------------------------------------------------------------------------------------
  // verify
  // -------------------------------------------------------------------------------------------

  async function verify(i: GoalVerifierInput): Promise<GoalVerifierResult> {
    const goal = store.get(i.goal.id) ?? i.goal;
    const lock = store.getLock(goal.id);
    if (!lock) throw new Error(`goal ${goal.id} has no locked checks to verify against`);

    // The wall clock, chained to the run's signal.
    const ctl = new AbortController();
    let expired = false;
    const onAbort = () => ctl.abort();
    if (i.signal.aborted) ctl.abort();
    else i.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      expired = true;
      ctl.abort();
    }, deps.maxVerifySec * 1000);

    const ctx: Ctx = {
      goal,
      attemptN: i.attemptN,
      lock,
      signal: ctl.signal,
      rows: new Map(),
      expired: () => expired,
    };
    try {
      const result = await verifyLocked(ctx, i);
      // The run's own abort (not the wall clock) means every unverifiable outcome above is an abort, not a judgement.
      if (i.signal.aborted) throw new VerifyAbortedError();
      return result;
    } catch (err) {
      if (err instanceof LockViolationError) {
        if (i.signal.aborted) throw new VerifyAbortedError();
        return lockViolation(lock, err.detail, i.attemptN);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      i.signal.removeEventListener('abort', onAbort);
    }
  }

  function lockViolation(
    lock: GoalCheckLock,
    detail: string,
    attemptN: number,
  ): GoalVerifierResult {
    store.appendEvent(lock.goalId, 'lock_violation', { detail, attemptN });
    return {
      score: 0,
      perCriterion: [],
      lockSha256: lock.payloadSha256,
      flags: ['lock_violation'],
      decision: 'review',
      reviewReason: `lock_violation: ${detail}`,
    };
  }

  async function verifyLocked(ctx: Ctx, i: GoalVerifierInput): Promise<GoalVerifierResult> {
    const { lock, goal } = ctx;
    const spec = lock.payload.spec;

    // 1. the lock itself, and the goal text it covers
    verifyLock(lock, lockedEventSha(goal.id));
    if (lock.payload.goalTextSha256 !== sha256Hex(goal.goalText)) {
      throw new LockViolationError('goal text differs from the text the checks were locked for');
    }
    const lockedRows = store
      .listEvidence(goal.id)
      .filter((r) => r.kind === 'baseline' && r.criterionId === null && r.purgedAt === null);
    const baseline = await readBaseline(goal.id);

    const ws = deps.workspaceFor(goal.personalityId);
    const results = new Map<string, CheckResult>();
    const flags: string[] = [];
    let infra: string[] = [];

    const settleAll = (status: 'fail' | 'unverifiable', detail: string) => {
      for (const c of spec.checks) {
        const prior = results.get(c.id);
        if (prior?.outcome.status === 'fail' && status === 'unverifiable') continue;
        results.set(c.id, {
          outcome: {
            checkId: c.id,
            status,
            strength: checkStrength(c),
            detail,
            evidenceIds: prior?.outcome.evidenceIds ?? [],
          },
        });
      }
    };
    /** Demote what ran when the ground moved or could not be inspected. */
    const demote = (status: 'fail' | 'unverifiable', detail: string) => {
      for (const c of spec.checks) {
        const r = results.get(c.id);
        if (r?.outcome.status === 'pass') {
          results.set(c.id, { outcome: { ...r.outcome, status, detail } });
        }
      }
    };
    const inspectionStatus = (cause: Cause): 'fail' | 'unverifiable' =>
      cause === 'workspace' ? 'fail' : 'unverifiable';

    let proceed = true;
    if (!(await sandbox.isAvailable())) {
      settleAll('unverifiable', 'the check sandbox (docker) is not available');
      proceed = false;
    }

    // 2a. manifest before
    let beforeSha: string | null = null;
    if (proceed) {
      try {
        beforeSha = (await sandbox.manifest(ws, ctx.signal)).sha256;
      } catch (err) {
        const cause = causeOf(err);
        settleAll(
          ctx.signal.aborted ? 'unverifiable' : inspectionStatus(cause),
          `workspace could not be inspected (${cause}): ${errText(err)}`,
        );
        proceed = false;
      }
    }

    // 3. the checks, one at a time (they may share external state)
    if (proceed) {
      for (const c of spec.checks) {
        results.set(c.id, await runCheck(ctx, c, ws, lockedRows));
      }
      // 2b. manifest after: a worker process still writing makes every result unreliable
      try {
        const after = (await sandbox.manifest(ws, ctx.signal)).sha256;
        if (beforeSha !== null && after !== beforeSha) {
          demote('unverifiable', 'workspace changed during verification');
        }
      } catch (err) {
        const cause = causeOf(err);
        demote(
          ctx.signal.aborted ? 'unverifiable' : inspectionStatus(cause),
          `workspace could not be re-inspected (${cause}): ${errText(err)}`,
        );
      }
    }

    // 4. diff evidence and test-infrastructure tampering
    if (proceed) {
      if (baseline === 'missing') {
        demote('unverifiable', 'no workspace baseline was captured; the changes cannot be listed');
      } else {
        try {
          const d = await sandbox.diff(
            {
              workspaceHostPath: ws,
              gitHead: baseline.gitHead,
              baselineManifest: baseline.listing,
            },
            ctx.signal,
          );
          await put(ctx, 'diff', 'runner', null, d.text, 'text/x-diff');
          infra = await testInfraReasons(ctx, ws, d);
          if (infra.length > 0) flags.push('test_infra_changed');
        } catch (err) {
          const cause = causeOf(err);
          demote(
            ctx.signal.aborted ? 'unverifiable' : inspectionStatus(cause),
            `the workspace diff is unavailable (${cause}): ${errText(err)}`,
          );
        }
      }
    }

    // 5. the worker's own words, as a claim
    const claim = i.summary ?? i.output;
    await put(ctx, 'worker_summary', 'worker', null, claim, 'text/plain');

    // 6. rubric
    const rubric: RubricOutcome[] = [];
    for (const item of spec.rubric) {
      rubric.push(await judgeItem(ctx, item, ws, proceed));
    }

    // 7. verdict
    const checks = spec.checks
      .map((c) => results.get(c.id)?.outcome)
      .filter((o) => o !== undefined);
    const verdict = buildVerdict({
      spec,
      checks,
      rubric,
      flags,
      lockSha256: lock.payloadSha256,
      evidence: ctx.rows,
      workerSandboxed: deps.workerSandboxed(goal.personalityId),
    });

    const gaps = new Map<string, string>();
    for (const [id, r] of results) if (r.gap) gaps.set(id, r.gap);
    for (const r of rubric) {
      const item = spec.rubric.find((x) => x.id === r.itemId);
      if (!item) continue;
      if (r.status === 'fail') {
        const why = r.votes.map((v) => v.rationale).find((x) => x) ?? 'the judges found it unmet';
        gaps.set(item.id, `${item.description}: ${why}`);
      } else if (r.status === 'contested')
        gaps.set(item.id, `${item.description}: judges disagree`);
    }
    const reviewReason =
      verdict.reviewReason === 'test_infra_changed'
        ? `test_infra_changed: ${infra.join('; ').slice(0, 400)}`
        : verdict.reviewReason;
    return {
      ...verdict,
      perCriterion: verdict.perCriterion.map((cr) => {
        const gap = gaps.get(cr.id);
        return gap === undefined || cr.status === 'pass' ? cr : { ...cr, gap };
      }),
      ...(reviewReason === undefined ? {} : { reviewReason }),
      ...(verdict.verification === undefined ? {} : { level: verdict.verification }),
    };
  }

  async function testInfraReasons(
    ctx: Ctx,
    ws: string,
    d: { text: string; changedPaths: string[] },
  ): Promise<string[]> {
    const pkgPaths = d.changedPaths.filter((p) => /(^|\/)package\.json$/i.test(p));
    const current = new Map<string, string>();
    if (pkgPaths.length > 0) {
      const read = await sandbox.readFiles(ws, pkgPaths, ctx.signal);
      for (const f of read) if ('content' in f) current.set(f.path, f.content);
    }
    return detectTestInfraChanges({
      changedPaths: d.changedPaths,
      lockFiles: ctx.lock.payload.lockedFiles.map((f) => f.path),
      packageJsonScriptDiffs: packageJsonScriptDiffs({
        changedPaths: d.changedPaths,
        diffText: d.text,
        current,
      }),
    });
  }

  // -------------------------------------------------------------------------------------------
  // evidence helpers
  // -------------------------------------------------------------------------------------------

  async function put(
    ctx: Ctx,
    kind: EvidenceKind,
    producer: EvidenceRow['producer'],
    criterionId: string | null,
    text: string,
    mime: string,
    secretValues?: ReadonlyMap<string, string>,
  ): Promise<EvidenceRow> {
    const row = await evidence.put({
      goalId: ctx.goal.id,
      attemptN: ctx.attemptN,
      criterionId,
      kind,
      producer,
      mime,
      text,
      ...(secretValues && secretValues.size > 0 ? { secretValues } : {}),
    });
    ctx.rows.set(row.id, row);
    return row;
  }

  /** Last `FAILURE_TAIL_CHARS` of the already-redacted output; a residual-secret row yields nothing. */
  async function tailOf(rows: readonly EvidenceRow[]): Promise<string> {
    let out = '';
    for (const row of rows) {
      const r = await evidence.read(row, { operator: false });
      if ('text' in r && r.text.trim() !== '') out += `${out ? '\n' : ''}${r.text.trim()}`;
    }
    return out.slice(-FAILURE_TAIL_CHARS);
  }

  const unverifiable = (
    c: ExecutableCheck,
    detail: string,
    evidenceIds: string[] = [],
  ): CheckResult => ({
    outcome: {
      checkId: c.id,
      status: 'unverifiable',
      strength: checkStrength(c),
      detail,
      evidenceIds,
    },
  });

  async function failed(
    c: ExecutableCheck,
    detail: string,
    rows: readonly EvidenceRow[],
  ): Promise<CheckResult> {
    const tail = await tailOf(rows);
    return {
      outcome: {
        checkId: c.id,
        status: 'fail',
        strength: checkStrength(c),
        detail,
        evidenceIds: rows.map((r) => r.id),
      },
      gap: `${c.description}: ${detail}${tail ? `\n${tail}` : ''}`,
    };
  }

  const passed = (
    c: ExecutableCheck,
    detail: string,
    rows: readonly EvidenceRow[],
    strength: CheckStrength = checkStrength(c),
  ): CheckResult => ({
    outcome: {
      checkId: c.id,
      status: 'pass',
      strength,
      detail,
      evidenceIds: rows.map((r) => r.id),
    },
  });

  /** Why the check was cut short, when the wall clock or the run's signal fired. */
  const abortDetail = (ctx: Ctx): string =>
    ctx.expired()
      ? `verification time limit (maxVerifySec ${deps.maxVerifySec}s) reached`
      : 'verification was aborted';

  // -------------------------------------------------------------------------------------------
  // one check
  // -------------------------------------------------------------------------------------------

  async function resolveSecret(
    ref: string,
    values: Map<string, string>,
  ): Promise<{ value: string } | { error: string }> {
    const m = SECRET_REF.exec(ref);
    if (!m) return { error: `${ref} is not a secret reference` };
    const name = m[1] ?? '';
    let value: string | null;
    try {
      value = await deps.secrets.get(name);
    } catch (err) {
      return { error: `secret ${name} could not be read: ${errText(err)}` };
    }
    if (value === null || value === '') return { error: `secret ${name} is not set` };
    values.set(sanitizeSecretLabel(name), value);
    return { value };
  }

  async function runCheck(
    ctx: Ctx,
    c: ExecutableCheck,
    ws: string,
    lockedRows: readonly EvidenceRow[],
  ): Promise<CheckResult> {
    if (ctx.signal.aborted) return unverifiable(c, abortDetail(ctx));
    try {
      const result = await runCheckInner(ctx, c, ws, lockedRows);
      // An abort mid-check is not a judgement of the check.
      if (ctx.signal.aborted && result.outcome.status !== 'pass') {
        return unverifiable(c, abortDetail(ctx), result.outcome.evidenceIds);
      }
      return result;
    } catch (err) {
      if (err instanceof LockViolationError) throw err;
      if (ctx.signal.aborted) return unverifiable(c, abortDetail(ctx));
      deps.logger.warn('goal verifier: a check could not be run', {
        goalId: ctx.goal.id,
        checkId: c.id,
        err,
      });
      return unverifiable(c, `the check could not be run: ${errText(err)}`);
    }
  }

  async function runCheckInner(
    ctx: Ctx,
    c: ExecutableCheck,
    ws: string,
    lockedRows: readonly EvidenceRow[],
  ): Promise<CheckResult> {
    const secretValues = new Map<string, string>();
    switch (c.kind) {
      case 'http':
        return runHttp(ctx, c, secretValues);
      case 'file':
        return runFile(ctx, c, ws);
      case 'sql': {
        const image = deps.images.byDriver[c.driver];
        if (image === undefined) {
          return unverifiable(c, `no check image is configured for the ${c.driver} driver`);
        }
        const dsn = await resolveSecret(c.dsn, secretValues);
        if ('error' in dsn) return unverifiable(c, dsn.error);
        const compiled = compileSqlCheck(c, image);
        const plan = basePlan(ctx, c, ws, {
          ...compiled,
          env: { ...compiled.env, [SQL_DSN_ENV]: dsn.value },
        });
        return runSandboxed(ctx, c, plan, secretValues);
      }
      case 'test':
      case 'command': {
        const env: Record<string, string> = {};
        if (c.kind === 'command') {
          for (const [name, ref] of Object.entries(c.env ?? {})) {
            const r = await resolveSecret(ref, secretValues);
            if ('error' in r) return unverifiable(c, r.error);
            env[name] = r.value;
          }
        }
        const lockedFiles = await stageLocked(ctx, c, lockedRows);
        const plan = basePlan(ctx, c, ws, {
          image: deps.images.default,
          run: c.run,
          env,
          network: c.kind === 'command' && c.network === 'egress' ? 'bridge' : 'none',
          lockedFiles,
        });
        return runSandboxed(ctx, c, plan, secretValues);
      }
    }
  }

  function basePlan(
    ctx: Ctx,
    c: ExecutableCheck,
    ws: string,
    over: Pick<CheckRunPlan, 'image' | 'run' | 'env' | 'network'> & {
      lockedFiles?: CheckRunPlan['lockedFiles'];
    },
  ): CheckRunPlan {
    return {
      goalId: ctx.goal.id,
      attemptN: ctx.attemptN,
      checkId: c.id,
      image: over.image,
      run: over.run,
      timeoutSec: c.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
      network: over.network,
      env: over.env,
      workspace: {
        hostPath: ws,
        mode: c.kind === 'command' ? (c.workspace ?? 'snapshot') : 'snapshot',
      },
      lockedFiles: over.lockedFiles ?? [],
      wantJUnit: c.kind === 'test' && c.report === 'junit',
    };
  }

  /** Re-hash every locked file against the lock before it goes to the sandbox (D3 enforcer 4). */
  async function stageLocked(
    ctx: Ctx,
    c: ExecutableCheck,
    lockedRows: readonly EvidenceRow[],
  ): Promise<Array<{ path: string; content: string }>> {
    const paths = c.kind === 'test' || c.kind === 'command' ? (c.lockFiles ?? []) : [];
    const files: Array<{ path: string; content: string }> = [];
    for (const path of paths) {
      const entry = ctx.lock.payload.lockedFiles.find((f) => f.path === path);
      if (!entry) throw new LockViolationError(`locked file ${path} is not in the lock`);
      const row = lockedRows.find((r) => r.contentSha256 === entry.sha256);
      if (!row) throw new LockViolationError(`locked file ${path} has no stored bytes`);
      const read = await evidence.read(row, { operator: true });
      if (!('text' in read)) throw new LockViolationError(`locked file ${path}: ${read.refused}`);
      if (sha256Hex(read.text) !== entry.sha256) {
        throw new LockViolationError(`locked file ${path} differs from the lock`);
      }
      files.push({ path, content: read.text });
    }
    return files;
  }

  async function runSandboxed(
    ctx: Ctx,
    c: ExecutableCheck,
    plan: CheckRunPlan,
    secretValues: ReadonlyMap<string, string>,
  ): Promise<CheckResult> {
    const r = await sandbox.run(plan, ctx.signal);
    if (ctx.signal.aborted) return unverifiable(c, abortDetail(ctx));
    const isSql = c.kind === 'sql';
    const rows: EvidenceRow[] = [];
    rows.push(
      await put(
        ctx,
        isSql ? 'sql_result' : 'check_stdout',
        'runner',
        c.id,
        r.stdout,
        'text/plain',
        secretValues,
      ),
    );
    rows.push(await put(ctx, 'check_stderr', 'runner', c.id, r.stderr, 'text/plain', secretValues));
    if (r.junit !== null) {
      rows.push(await put(ctx, 'junit', 'runner', c.id, r.junit, 'application/xml', secretValues));
    }
    return mapRun(c, r, rows);
  }

  /** Decisions P21 and the D1 matchers: turn a sandbox result into a verdict for one check. */
  async function mapRun(
    c: ExecutableCheck,
    r: CheckRunResult,
    rows: readonly EvidenceRow[],
  ): Promise<CheckResult> {
    const ids = rows.map((x) => x.id);
    if (r.setupFailed) {
      const cause = r.setupCause ?? 'infra';
      const line = r.stderr.trim().split('\n')[0] ?? '';
      const detail = `the check could not start (${cause}): ${line}`.trim();
      return cause === 'workspace' ? failed(c, detail, rows) : unverifiable(c, detail, ids);
    }
    const timeout = c.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    if (r.timedOut) return failed(c, `timeout after ${timeout}s`, rows);

    if (c.kind === 'test') {
      let summary: JUnitSummary | null = null;
      if (c.report === 'junit') {
        if (r.exitCode === null) return failed(c, 'the test process was killed', rows);
        if (r.junit === null) {
          return unverifiable(c, 'the junit report is missing', ids);
        }
        const parsed = parseJUnit(r.junit);
        if ('error' in parsed) {
          return unverifiable(c, `the junit report does not parse: ${parsed.error}`, ids);
        }
        summary = parsed;
      }
      const j = judgeTestReport(c, summary, r.exitCode ?? -1);
      return j.pass ? passed(c, j.detail, rows, j.strength) : failed(c, j.detail, rows);
    }

    if (c.kind === 'sql') {
      if (r.exitCode !== 0)
        return failed(c, `the query failed (exit ${r.exitCode ?? 'none'})`, rows);
      const m = evaluateMatcher(c.expect, r.stdout, { truncated: r.stdoutTruncated });
      return m.ok ? passed(c, m.detail, rows) : failed(c, m.detail, rows);
    }

    if (c.kind === 'command') {
      const want = c.expectExit ?? 0;
      if (r.exitCode !== want) {
        return failed(c, `exit code ${r.exitCode ?? 'none'}, expected ${want}`, rows);
      }
      if (c.stdout) {
        const m = evaluateMatcher(c.stdout, r.stdout, { truncated: r.stdoutTruncated });
        if (!m.ok) return failed(c, `stdout: ${m.detail}`, rows);
      }
      if (c.stderr) {
        const m = evaluateMatcher(c.stderr, r.stderr, { truncated: r.stderrTruncated });
        if (!m.ok) return failed(c, `stderr: ${m.detail}`, rows);
      }
      return passed(c, `exit code ${want}`, rows);
    }
    return unverifiable(c, 'unsupported check kind', ids);
  }

  async function runHttp(
    ctx: Ctx,
    c: Extract<ExecutableCheck, { kind: 'http' }>,
    secretValues: Map<string, string>,
  ): Promise<CheckResult> {
    let secretProblem: string | null = null;
    const res = await runHttpCheck(
      c,
      {
        fetch: deps.fetch,
        resolveSecret: async (name) => {
          const r = await resolveSecret(`\${secrets:${name}}`, secretValues);
          if ('error' in r) {
            secretProblem = r.error;
            return null;
          }
          return r.value;
        },
      },
      ctx.signal,
    );
    if (secretProblem !== null) return unverifiable(c, secretProblem);
    if (ctx.signal.aborted) return unverifiable(c, abortDetail(ctx));
    const text =
      res.status === null
        ? `request failed: ${res.error ?? 'unknown error'}`
        : `HTTP ${res.status}\n\n${res.body}`;
    const row = await put(ctx, 'http_response', 'runner', c.id, text, 'text/plain', secretValues);
    if (res.status === null)
      return failed(c, `request failed: ${res.error ?? 'unknown error'}`, [row]);
    const expected = Array.isArray(c.expectStatus) ? c.expectStatus : [c.expectStatus];
    if (!expected.includes(res.status)) {
      return failed(c, `status ${res.status}, expected ${expected.join(' or ')}`, [row]);
    }
    if (c.body_match) {
      const m = evaluateMatcher(c.body_match, res.body, { truncated: res.truncated });
      if (!m.ok) return failed(c, `body: ${m.detail}`, [row]);
    }
    return passed(c, `status ${res.status}`, [row]);
  }

  async function runFile(
    ctx: Ctx,
    c: Extract<ExecutableCheck, { kind: 'file' }>,
    ws: string,
  ): Promise<CheckResult> {
    const [file] = await sandbox.readFiles(ws, [c.path], ctx.signal);
    if (!file) return unverifiable(c, 'the file could not be read');
    if ('error' in file) {
      if (file.error === 'missing') {
        if (c.exists) {
          const row = await put(
            ctx,
            'check_stdout',
            'runner',
            c.id,
            `${c.path}: missing`,
            'text/plain',
          );
          return failed(c, `${c.path} does not exist`, [row]);
        }
        const row = await put(
          ctx,
          'check_stdout',
          'runner',
          c.id,
          `${c.path}: missing`,
          'text/plain',
        );
        return passed(c, `${c.path} does not exist`, [row]);
      }
      if (file.error === 'no result' || file.error === 'output truncated') {
        return unverifiable(c, `${c.path} could not be read: ${file.error}`);
      }
      const row = await put(
        ctx,
        'check_stdout',
        'runner',
        c.id,
        `${c.path}: ${file.error}`,
        'text/plain',
      );
      return failed(c, `${c.path}: ${file.error}`, [row]);
    }
    const limit = c.maxBytes;
    const cut = limit !== undefined && Buffer.byteLength(file.content, 'utf-8') > limit;
    const content = cut
      ? Buffer.from(file.content, 'utf-8').subarray(0, limit).toString('utf-8')
      : file.content;
    const row = await put(ctx, 'check_stdout', 'runner', c.id, content, 'text/plain');
    if (!c.exists) return failed(c, `${c.path} exists`, [row]);
    if (c.content) {
      const m = evaluateMatcher(c.content, content, { truncated: cut });
      if (!m.ok) return failed(c, `content: ${m.detail}`, [row]);
    }
    return passed(c, `${c.path} exists`, [row]);
  }

  // -------------------------------------------------------------------------------------------
  // rubric
  // -------------------------------------------------------------------------------------------

  const unjudged = (item: RubricItem): RubricOutcome => ({
    itemId: item.id,
    status: 'unverifiable',
    score: null,
    votes: [],
    evidenceIds: [],
    judgeFamily: 'cross',
  });

  async function judgeItem(
    ctx: Ctx,
    item: RubricItem,
    ws: string,
    inspected: boolean,
  ): Promise<RubricOutcome> {
    // No panel, or nothing was inspected (so there is no runner evidence to judge): unverifiable.
    if (!deps.panel || !inspected || ctx.signal.aborted) return unjudged(item);
    let out: RubricOutcome;
    try {
      const input: JudgeInput = {
        goalText: ctx.goal.goalText,
        item,
        evidence: await judgeEvidence(ctx, item, ws),
      };
      out = await deps.panel.judge(input, ctx.signal);
    } catch (err) {
      if (err instanceof LockViolationError) throw err;
      deps.logger.warn('goal verifier: the judge panel failed', {
        goalId: ctx.goal.id,
        itemId: item.id,
        err,
      });
      return unjudged(item);
    }
    if (out.votes.length === 0) return out;
    const text = out.votes
      .map(
        (v) =>
          `${v.alias} (${v.family}): met=${String(v.met)} score=${String(v.score)}${
            v.error ? ` error=${v.error}` : ''
          }\n${v.rationale}`,
      )
      .join('\n\n');
    const row = await put(ctx, 'judge_rationale', 'judge', item.id, text, 'text/plain');
    return { ...out, evidenceIds: [...out.evidenceIds, row.id] };
  }

  async function judgeEvidence(
    ctx: Ctx,
    item: RubricItem,
    ws: string,
  ): Promise<JudgeInput['evidence']> {
    const wants: readonly string[] =
      item.evidence.length > 0 ? item.evidence : ['diff', 'check_results'];
    const runnerKinds: ReadonlySet<EvidenceKind> = new Set([
      'check_stdout',
      'check_stderr',
      'junit',
      'http_response',
      'sql_result',
    ]);
    const picked: EvidenceRow[] = [];
    const add = (rows: Iterable<EvidenceRow>) => {
      for (const r of rows) if (!picked.some((p) => p.id === r.id)) picked.push(r);
    };
    const all = [...ctx.rows.values()];
    // Runner evidence first, claims last: the budget below cuts the claims first.
    if (wants.includes('diff')) add(all.filter((r) => r.kind === 'diff'));
    if (wants.includes('check_results')) {
      add(all.filter((r) => runnerKinds.has(r.kind) && r.criterionId !== null));
    }
    for (const w of wants) {
      if (!w.startsWith('files:')) continue;
      const path = w.slice('files:'.length);
      const [file] = await sandbox.readFiles(ws, [path], ctx.signal);
      if (file && 'content' in file) {
        // File bytes the worker wrote are a claim, never runner proof.
        add([await put(ctx, 'worker_artifact', 'worker', item.id, file.content, 'text/plain')]);
      }
    }
    if (wants.includes('worker_summary')) add(all.filter((r) => r.kind === 'worker_summary'));

    const out: JudgeInput['evidence'] = [];
    let left = MAX_JUDGE_EVIDENCE_CHARS;
    for (const row of picked) {
      if (left <= 0) break;
      const r = await evidence.read(row, { operator: false });
      if (!('text' in r)) continue; // residual-secret rows never go to a judge
      const text = r.text.length > left ? r.text.slice(-left) : r.text;
      left -= text.length;
      out.push({ id: row.id, kind: row.kind, producer: row.producer, text });
    }
    return out;
  }

  return {
    needsApproval,
    autoLock: (goal) => deps.review.autoLock(goal.id),
    verify,
    captureBaseline,
    approvedCheckDescriptions,
  };
}
