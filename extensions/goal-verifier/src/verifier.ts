// createGoalVerifier: verifies one goal attempt against its LOCKED checks (decisions D3, D5, D7, D8).
//
// Single owner of verification verdicts (global-constraints "Single owners"): `GoalRunner.judgeAttempt` is the
// one caller of `verify`. This module never writes goal status; it appends evidence rows, the `lock_violation`
// event, and returns a verdict whose `decision` the runner maps.
//
// Layout (size gate): baseline.ts holds `captureBaseline`, `baselineRow`, `readBaseline`; check-run.ts holds
// `runCheck`, `stageLocked`, `mapRun`, `put` and the other per-check helpers; rubric-judge.ts holds `judgeItem` and
// `judgeEvidence`. Enforcers named below live in those files when they are not in this one.
//
// Guarantees and their enforcers (rule 12). Every test name is a case of the verifier*.test.ts files (verifier-fixtures.ts holds the shared harness) unless stated:
//   - a tampered lock, goal text or locked-file blob never completes a goal ........ `verifyLock` + `stageLocked`
//       -> `lock_violation` event and `decision: 'review'`; pinned by "R2 tampered payload parks for review...",
//       "R2 tampered locked-file blob parks for review", "goal text drift is a violation".
//   - the first checks_locked event decides, not the latest ........................ `lockedEventSha` (first match in
//       event order); pinned by "the first checks_locked event decides: a later forged one changes nothing".
//   - the baseline listing is runner-produced and content-addressed ................ `captureBaseline` stores it with
//       `EvidenceStore.putLockedFile` (criterion `WORKSPACE_BASELINE`) and `verify` reads it back through
//       `EvidenceStore.read` (re-hashed); a mismatch is a `lock_violation`. The worker never supplies it. Pinned by
//       "is stored once, content-addressed, and read back for diff()", "a tampered baseline row is a lock violation".
//   - a check strong only through fail_to_pass is strong only if it failed before the work ... `runBaselineChecks`
//       (run once by `captureBaseline`, criterion `CHECKS_BASELINE`) and `buildVerdict`'s `strengthOf`
//       (`checkStrength(c, failed)`); pinned by verifier-baseline-run.test.ts.
//   - the FIRST baseline row of a kind wins ........................................ `baselineRow` takes the first row;
//       pinned by "V23 the FIRST baseline row wins: an appended row cannot replace it".
//   - the stored listing is the one the lock recorded ................................ `verifyLocked` compares
//       sha256(listing) with `lock.payload.baseline.manifestSha256`, which MUST be a sha256 hex string (P24; a
//       non-hex value is a violation even with no baseline); pinned by "a stored baseline listing whose sha256
//       differs from the lock is a lock violation" and "R3-7 ...".
//   - checks run in the lock's images, never current config ........................ `runCheckInner` reads
//       `lock.payload.sandbox` (P24); pinned by "check images come from the lock even when deps.images differs" and
//       "a driver the lock recorded no image for is unverifiable...".
//   - the baseline never consumes the goal evidence budget ........................... `EvidenceStore.putLockedFile`
//       has its own ceiling (P23); pinned by "a huge workspace listing does not turn later stdout evidence into stubs"
//       and evidence-store-locked.test.ts "P23 a large baseline does not consume the goal budget".
//   - a diff that cannot be computed is never "no changes" ............................ the diff block of `verifyLocked`
//       maps every SandboxInspectionError / other throw by cause; pinned by "diff failure is unverifiable, never
//       \"no changes\"", "a plain diff throw is unverifiable too", "a workspace-caused inspection failure maps to fail".
//   - a workspace that could not be inspected, or moved, never keeps a pass ............ `demote`; pinned by "V51 ...",
//       "V53 ...", "a workspace that changed during verification is unverifiable", "V35 a workspace change demotes
//       passes only".
//   - setup causes map by P21: workspace -> FAIL, limit|infra -> unverifiable ......... `mapRun`; pinned by the "setupCause
//       %s -> %s" cases.
//   - a truncated stream never satisfies a matcher ................................... `evaluateMatcher(..., {truncated})`
//       at all five sites; pinned by "truncated stdout fails not_contains", "V7", "V8", "V9", "V42".
//   - a failed or unreadable query / file never passes ................................ pinned by "V46", "V40", "V41".
//   - a `test` check whose report is missing or does not parse FAILS (P25) ............. `mapRun`; exit first: a non-zero
//       exit is FAIL whatever `CheckRunResult.junitCause` says; only an exit-0 run whose cause is infra|limit (a failed
//       or over-cap `docker cp`, our own result, P26) stays unverifiable, workspace or no cause fails; pinned by "P25 ...",
//       "I-C ..." and "R3-1 exit %s with a null report ...".
//   - worker-added or changed test infrastructure parks the attempt WHEN THE LOCK STAGES A FILE ... `detectTestInfraChanges`
//       (classed reasons) -> `infraFlags` (infra-flags.ts): a changed locked file (lock not only plain docs, `isPlainDoc`)
//       or a `non-canonical path:` is tamper `test_infra_changed` (`TAMPER_FLAGS`); a dependency change is `deps_changed`
//       and a runner/config change `runner_config_changed` (`INFRA_REVIEW_FLAGS`, still a `buildVerdict` review); .git
//       paths do not trip it. With no locked file (or only docs) it is the informational flag `infra_changed`, which never
//       parks the attempt. Pinned by "R6 conftest added...", "R6 locked test edited parks for review", "git noise is not
//       test_infra_changed" and verifier-infra-changed.test.ts.
//   - a locked test file the junit report attributes no case to raises the informational `locked_tests_unseen`
//       ........ `lockedTestsUnseen` (infra-flags.ts) over `lockedTestCoverage` (junit.ts); pinned by
//       verifier-infra-changed.test.ts "locked_tests_unseen".
//   - the WHOLE parsed package.json, minus a metadata allowlist, is compared against the baseline copy, never diff text
//       (P22, P27) ........ `captureBaseline` stores every package.json (criterion `PACKAGE_MANIFESTS_BASELINE`, read in chunks of
//       100), `packageReasons` re-reads the ones whose content-hash listing entry changed and compares with
//       `packageManifestChanges`; a parse failure, unreadable file or missing copy fails closed. Globs and segment rules
//       (lockfiles, setup and config files, PnP, vendor, site-packages) are `detectTestInfraChanges`. Pinned by "E1".."E4",
//       "P27 ...", "I-A ...", "a baseline with no manifests copy is flagged...", and test-infra.test.ts "P27 ...".
//   - a symlinked package.json is followed only to a regular file of the baseline listing; any other link fails closed
//       on every attempt ........ `packageSources` (package-binding.ts); pinned by "R3-2 ...", "PS1", "PS2".
//   - a package.json text that decides a verdict is the text the after-manifest listing recorded ........ `unboundReads`
//       (package-binding.ts) via `testInfraReasons`; a mismatch demotes passes to unverifiable. Pinned by "PT1" and "a re-read whose path
//       the after-manifest does not list is unverifiable" (verifier-approval.test.ts).
//   - everything the after-manifest saw changed must still be in the diff listing ........ the diff block of `verifyLocked`
//       (`compareListings`); pinned by "R3-3 ..." (verifier-d3-round3.test.ts) and "PT2" (verifier-approval.test.ts).
//   - a worker-only claim is never proof ............................................. `buildVerdict` gets ONLY the rows
//       this call created (`ctx.rows`), so the "evidence scoped to this goal and attempt" obligation of
//       buildVerdict is enforced here; pinned by "evidence map holds only this attempt..." and "V26 a prior attempt's
//       judge row cannot prove this attempt's rubric pass".
//   - a rubric `pass` has a judge row, and nothing is judged without inspection ....... `judgeItem` appends the persisted
//       `judge_rationale` row id; pinned by "converged with a panel cites a persisted judge row", "V27".
//   - detail and gap strings never carry a resolved secret or a token shape ............ `runCheck` (exact values of the
//       check's secrets) and the final pass of `verifyLocked` (`EvidenceStore.redactText` with the resolved secrets of ALL
//       checks, `ctx.secrets`); pinned by the "detail strings are redacted before they enter the verdict" cases.
//   - the wall clock is bounded ....................................................... `maxVerifySec` timer chained to the
//       run's signal; pinned by "maxVerifySec exhaustion makes the remaining checks unverifiable".
//   - a caller abort is never a verdict ............................................... `verify` throws `VerifyAbortedError`
//       when the run's own signal fired; pinned by "caller abort throws instead of returning a verdict".
//
// Limitations (no enforcer):
//   - The baseline listing is stored raw (path, mode, size and digest of every path, `.git` included) as ONE blob
//     under the baseline ceiling (`baselineCapBytes`, default 256 MiB, apart from the 32 MiB goal budget). A larger
//     tree makes `captureBaseline` throw and the runner fails the goal ("Baseline capture failed"). So does an EMPTY
//     workspace at lock time: a goal locked on an empty workspace never captures a baseline (there is nothing to
//     list), the runner fails it, and a verify without a baseline row is unverifiable. Pinned by "an EMPTY
//     workspace is refused at capture".
//   - A worker that changes dependencies, lockfiles, installer or runner config, or any non-metadata package.json key
//     is sent to review (`deps_changed` / `runner_config_changed`, P27) when the lock stages a file; with no locked
//     file it is `infra_changed` and the checks decide. LIMITATION: with no locked files, a pass proves only that worker-written code and tooling produce
//     the locked output.
//   - Not detected (check authors must lock what `run` executes): scripts called indirectly by `run`, Makefile, justfile,
//     custom-named setup files, tsconfig paths, other ecosystems (test-infra.ts header).
//   - In-process forgery: the locked test imports worker source, so worker code inside the test process can write
//     `/out/junit.xml` itself (docker-sandbox.ts `readJUnit`). No glob closes it. An executable check proves "the tests
//     the approver saw passed in a clean sandbox", not that the worker's code is honest; `verified` means no more.
//   - A process that outlives the checks can swap a file after the after-manifest and restore it before the read:
//     only a read that differs from the listed digest is caught (package-binding.ts header).
//   - An in-tree absolute symlink target for package.json is flagged on every attempt (test-infra.ts
//     `resolveLinkTarget`).
//   - A locked file is stored as UTF-8 text, so a non-UTF-8 fixture does not round-trip byte-exact: see the
//     evidence-store.ts header ("putLockedFile stores UTF-8 text"), not here.
//   - A secret that is not a valid identifier is scrubbed under a sanitised label in evidence.
import type { safeFetch } from '@ethosagent/safety-network';
import type {
  ApprovalTier,
  Goal,
  GoalCheckLock,
  GoalStore,
  GoalVerificationStore,
  Logger,
  SecretsResolver,
  Verdict,
  VerificationLevel,
} from '@ethosagent/types';
import { type BaselineCheckStatus, createBaselineStore, readChunked } from './baseline';
import { sha256Hex } from './canonical';
import { type CheckResult, type Ctx, createCheckRunner, errText } from './check-run';
import { SandboxInspectionError } from './docker-sandbox';
import type { EvidenceStore } from './evidence-store';
import { infraFlags, infraReviewReason, lockedTestsUnseen } from './infra-flags';
import { LockViolationError, verifyLock } from './lock';
import { compareListings } from './manifest-listing';
import { packageReasons } from './package-binding';
import type { JudgePanel } from './panel';
import { evaluateApproval } from './review-service';
import { createRubricJudge } from './rubric-judge';
import type { CheckSandbox } from './sandbox';
import { checkStrength, creatorSkipReason, provenByBaseline } from './spec';
import { detectTestInfraChanges, type InfraReason, type PackageSnapshot } from './test-infra';
import { buildVerdict, type RubricOutcome } from './verdict';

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
  /** The rev of the goal's latest saved draft, 0 when none. */
  latestDraftRev(goalId: string): number;
}

export interface GoalVerifierDeps {
  store: GoalStore & GoalVerificationStore;
  sandbox: CheckSandbox;
  evidence: EvidenceStore;
  /** Null when no judge is configured: every rubric item is then `unverifiable`. */
  panel: JudgePanel | null;
  secrets: SecretsResolver;
  fetch: typeof safeFetch;
  /**
   * The fetch of ONE goal's `http` checks, in place of `fetch`; `null` means `fetch`. Wiring returns
   * the mission's `missionFetch` for a mission goal (`runHttp` in check-run.ts reads it per check).
   */
  fetchFor?: (goal: Goal) => typeof safeFetch | null;
  /** Lock-on-approval and auto-lock live in the review service; the verifier only forwards. */
  review: { autoLock(goalId: string): Promise<boolean> };
  /** `goals.verifier.autoApprove`, read by `evaluateApproval` for `needsApproval`. */
  autoApprove: 'never' | 't0';
  /** The workdir the checks run in: the worker's (fs-reach `workdir`), or a mission goal's verify dir. */
  workspaceFor(goal: Pick<Goal, 'id' | 'personalityId'>): string;
  /** The worker's checks ran contained: a sandboxed posture, or a mission goal's materialized commit. */
  workerSandboxed(goal: Pick<Goal, 'id' | 'personalityId'>): boolean;
  mode: 'off' | 'optional' | 'required';
  smallGoalUsd: number;
  skipOrigins: ReadonlySet<string>;
  personalities: ReadonlySet<string> | 'all';
  /**
   * Feeds LOCK BUILDING only (review-service). `verify` never reads it: checks run in the image the lock
   * recorded (`lock.payload.sandbox`), so a config change after approval cannot swap the image (P24).
   */
  images: { default: string; byDriver: Readonly<Record<string, string>> };
  maxVerifySec: number;
  /** Cap on a parsed JUnit report; defaults to the sandbox's `limits.junitBytes` default (junit.ts). */
  junitMaxBytes?: number;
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

export { MAX_JUDGE_EVIDENCE_CHARS } from './rubric-judge';

const SHA256_HEX = /^[0-9a-f]{64}$/i;
type Cause = 'workspace' | 'limit' | 'infra';

/** A plain doc (`*.md`, `*.txt`, README*, LICENSE*) anchors nothing: test infrastructure cannot forge it. */
const PLAIN_DOC_RE = /(^|\/)(README|LICENSE)[^/]*$|\.(md|txt)$/i;
const isPlainDoc = (path: string): boolean => PLAIN_DOC_RE.test(path);

function causeOf(err: unknown): Cause {
  return err instanceof SandboxInspectionError ? err.setupCause : 'infra';
}

export function createGoalVerifier(deps: GoalVerifierDeps): GoalVerifier {
  const { store, sandbox, evidence } = deps;

  const baselines = createBaselineStore({ ...deps, runBaselineChecks });
  const { readBaseline } = baselines;
  const { put, runCheck } = createCheckRunner(deps);

  /**
   * fail_to_pass, enforced: each `provenByBaseline` check of the lock runs once on the pre-change workspace (as
   * attempt 0, its output stored like any check's). A check that could not run (no sandbox, a lock problem, an
   * error) is `unverifiable`, so it is not proven. Pinned by verifier-baseline-run.test.ts.
   */
  async function runBaselineChecks(goal: Goal): Promise<Record<string, BaselineCheckStatus>> {
    const lock = store.getLock(goal.id);
    const targets = lock?.payload.spec.checks.filter(provenByBaseline) ?? [];
    const out: Record<string, BaselineCheckStatus> = {};
    if (!lock || targets.length === 0) return out;
    if (!(await sandbox.isAvailable())) {
      for (const c of targets) out[c.id] = 'unverifiable';
      return out;
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), deps.maxVerifySec * 1000);
    const ctx: Ctx = {
      goal,
      attemptN: 0,
      lock,
      signal: ctl.signal,
      rows: new Map(),
      secrets: new Map(),
      expired: () => ctl.signal.aborted,
    };
    const lockedRows = store
      .listEvidence(goal.id)
      .filter((r) => r.kind === 'baseline' && r.criterionId === null && r.purgedAt === null);
    try {
      for (const c of targets) {
        try {
          out[c.id] = (await runCheck(ctx, c, deps.workspaceFor(goal), lockedRows)).outcome.status;
        } catch (err) {
          deps.logger.warn('goal verifier: a baseline check could not be run', {
            goalId: goal.id,
            checkId: c.id,
            err,
          });
          out[c.id] = 'unverifiable';
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return out;
  }
  const { judgeItem } = createRubricJudge(deps, put);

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
    if (deps.mode === 'optional' && goal.verify === false) {
      return { outcome: 'skip', reason: 'creator' };
    }
    const skip = creatorSkipReason(deps, goal);
    if (skip) return { outcome: 'skip', reason: skip };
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

  const latestDraftRev = (goalId: string): number => store.latestDraft(goalId)?.rev ?? 0;

  function approvedCheckDescriptions(goal: Goal): readonly string[] {
    const lock = store.getLock(goal.id);
    if (!lock) return [];
    return [
      ...lock.payload.spec.checks.map((c) => c.description),
      ...lock.payload.spec.rubric.map((r) => r.description),
    ];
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
      secrets: new Map(),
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
    // P24: the lock must record the sha256 of the baseline listing (wiring `buildLock` always writes one);
    // anything else is a hand-written or damaged lock.
    const lockedListingSha = lock.payload.baseline.manifestSha256;
    if (!SHA256_HEX.test(lockedListingSha)) {
      throw new LockViolationError('the lock records no sha256 for the workspace baseline listing');
    }
    const lockedRows = store
      .listEvidence(goal.id)
      .filter((r) => r.kind === 'baseline' && r.criterionId === null && r.purgedAt === null);
    const baseline = await readBaseline(goal.id);
    if (
      baseline !== 'missing' &&
      sha256Hex(baseline.listing).toLowerCase() !== lockedListingSha.toLowerCase()
    ) {
      throw new LockViolationError('workspace baseline listing differs from the lock');
    }

    const ws = deps.workspaceFor(goal);
    const results = new Map<string, CheckResult>();
    const flags: string[] = [];
    let infra: InfraReason[] = [];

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
    let afterListing: string | null = null;
    if (proceed) {
      for (const c of spec.checks) {
        results.set(c.id, await runCheck(ctx, c, ws, lockedRows));
      }
      // 2b. manifest after: a worker process still writing makes every result unreliable
      try {
        const afterManifest = await sandbox.manifest(ws, ctx.signal);
        afterListing = afterManifest.listing;
        const after = afterManifest.sha256;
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
          // The diff takes a fresh listing after the checks ran. Everything the after-manifest showed as
          // changed must still be listed, or a process that outlived the checks reverted the infra edits
          // the checks ran against (decisions P27). Content is bound separately: `unboundReads`.
          if (afterListing !== null) {
            const listed = new Set(d.changedPaths);
            const hidden = compareListings(baseline.listing, afterListing).filter(
              (x) => !listed.has(x.path),
            );
            if (hidden.length > 0) {
              demote(
                'unverifiable',
                `workspace changed during verification: ${hidden.length} change(s) seen after the checks are gone from the diff listing`,
              );
            }
          }
          const found = await testInfraReasons(
            ctx,
            ws,
            d.changedPaths,
            baseline.manifests,
            afterListing,
          );
          infra = found.reasons;
          if (found.unbound.length > 0) {
            demote(
              'unverifiable',
              `workspace changed during verification: package.json read does not match the listing (${found.unbound.join(', ').slice(0, 200)})`,
            );
          }
          // Anchored only when the lock stages a non-doc file: with none, there is no locked output a patched runner
          // could forge against a reviewer's expectation, and a locked README or LICENSE cannot be forged through
          // test infrastructure. Enforcer: isPlainDoc below and `infraFlags` (infra-flags.ts); pinned by
          // verifier-infra-changed.test.ts (README.md lock is infra_changed).
          const anchored = ctx.lock.payload.lockedFiles.some((f) => !isPlainDoc(f.path));
          flags.push(...infraFlags(anchored, infra));
        } catch (err) {
          const cause = causeOf(err);
          demote(
            ctx.signal.aborted ? 'unverifiable' : inspectionStatus(cause),
            `the workspace diff is unavailable (${cause}): ${errText(err)}`,
          );
        }
      }
    }

    // 4b. locked test files the junit reports attribute no case to
    const unseen = lockedTestsUnseen(spec.checks, results);
    if (unseen.files.length > 0) flags.push('locked_tests_unseen');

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
    // A check strong only through fail_to_pass is strong only when it failed on the pre-change workspace.
    const atBaseline = await baselines.readChecksBaseline(goal.id);
    const verdict = buildVerdict({
      spec,
      checks,
      rubric,
      flags,
      lockSha256: lock.payloadSha256,
      evidence: ctx.rows,
      workerSandboxed: deps.workerSandboxed(goal),
      strengthOf: (c) => checkStrength(c, atBaseline[c.id] === 'fail'),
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
    const reviewReason = infraReviewReason(verdict.reviewReason, infra, unseen);
    const redact = (t: string) => evidence.redactText(t, ctx.secrets);
    return {
      ...verdict,
      perCriterion: verdict.perCriterion.map((cr) => {
        const gap = gaps.get(cr.id);
        const merged = gap === undefined || cr.status === 'pass' ? cr : { ...cr, gap };
        return {
          ...merged,
          evidence: redact(merged.evidence),
          ...(merged.gap === undefined ? {} : { gap: redact(merged.gap) }),
          ...(merged.judges === undefined
            ? {}
            : { judges: merged.judges.map((j) => ({ ...j, rationale: redact(j.rationale) })) }),
        };
      }),
      ...(reviewReason === undefined ? {} : { reviewReason: redact(reviewReason) }),
      ...(verdict.verification === undefined ? {} : { level: verdict.verification }),
    };
  }

  async function testInfraReasons(
    ctx: Ctx,
    ws: string,
    changedPaths: readonly string[],
    snapshot: PackageSnapshot | null,
    afterListing: string | null,
  ): Promise<{ reasons: InfraReason[]; unbound: string[] }> {
    const pkg = await packageReasons({
      changedPaths,
      snapshot,
      afterListing,
      read: (paths) => readChunked(sandbox, ws, paths, ctx.signal),
    });
    return {
      reasons: detectTestInfraChanges({
        changedPaths,
        lockFiles: ctx.lock.payload.lockedFiles.map((f) => f.path),
        packageReasons: pkg.reasons,
      }),
      unbound: pkg.unbound,
    };
  }

  return {
    needsApproval,
    autoLock: (goal) => deps.review.autoLock(goal.id),
    verify,
    captureBaseline: baselines.captureBaseline,
    approvedCheckDescriptions,
    latestDraftRev,
  };
}
