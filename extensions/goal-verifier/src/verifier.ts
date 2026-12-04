// createGoalVerifier: verifies one goal attempt against its LOCKED checks (decisions D3, D5, D7, D8).
//
// Single owner of verification verdicts (global-constraints "Single owners"): `GoalRunner.judgeAttempt` is the
// one caller of `verify`. This module never writes goal status; it appends evidence rows, the `lock_violation`
// event, and returns a verdict whose `decision` the runner maps.
//
// Guarantees and their enforcers (rule 12). Every test name is a verifier.test.ts case unless stated:
//   - a tampered lock, goal text or locked-file blob never completes a goal ........ `verifyLock` + `stageLocked`
//       -> `lock_violation` event and `decision: 'review'`; pinned by "R2 tampered payload parks for review...",
//       "R2 tampered locked-file blob parks for review", "goal text drift is a violation".
//   - the first checks_locked event decides, not the latest ........................ `lockedEventSha` (first match in
//       event order); pinned by "the first checks_locked event decides: a later forged one changes nothing".
//   - the baseline listing is runner-produced and content-addressed ................ `captureBaseline` stores it with
//       `EvidenceStore.putLockedFile` (criterion `WORKSPACE_BASELINE`) and `verify` reads it back through
//       `EvidenceStore.read` (re-hashed); a mismatch is a `lock_violation`. The worker never supplies it. Pinned by
//       "is stored once, content-addressed, and read back for diff()", "a tampered baseline row is a lock violation".
//   - the FIRST baseline row of a kind wins ........................................ `baselineRow` takes the first row;
//       pinned by "V23 the FIRST baseline row wins: an appended row cannot replace it".
//   - the stored listing is the one the lock recorded ................................ `verifyLocked` compares
//       sha256(listing) with `lock.payload.baseline.manifestSha256` when that is a sha256 hex string (P24); pinned by
//       "a stored baseline listing whose sha256 differs from the lock is a lock violation".
//   - checks run in the lock's images, never current config ........................ `runCheckInner` reads
//       `lock.payload.sandbox` (P24); pinned by "check images come from the lock even when deps.images differs" and
//       "a driver the lock recorded no image for is unverifiable...".
//   - the baseline never consumes the goal evidence budget ........................... `EvidenceStore.putLockedFile`
//       has its own ceiling (P23); pinned by "a huge workspace listing does not turn later stdout evidence into stubs"
//       and evidence-store.test.ts "P23 a large baseline does not consume the goal budget".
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
//   - a `test` check whose report is missing or does not parse FAILS (P25) ............. `mapRun`; a missing report whose
//       `CheckRunResult.junitCause` is infra|limit (a failed or over-cap `docker cp`, our own result, P26) stays
//       unverifiable, workspace or no cause fails; pinned by "P25 ..." and "I-C ..." cases.
//   - worker-added or changed test infrastructure parks the attempt ................... `detectTestInfraChanges` ->
//       flag `test_infra_changed` -> `buildVerdict` review; .git paths do not trip it. Pinned by "R6 conftest added...",
//       "R6 locked test edited parks for review", "git noise is not test_infra_changed".
//   - the WHOLE parsed package.json, minus a metadata allowlist, is compared against the baseline copy, never diff text
//       (P22, P27) ........ `captureBaseline` stores every package.json (criterion `PACKAGE_SCRIPTS_BASELINE`, read in chunks of
//       100), `packageReasons` re-reads the ones whose content-hash listing entry changed and compares with
//       `packageManifestChanges`; a parse failure, unreadable file or missing copy fails closed. Globs and segment rules
//       (lockfiles, setup and config files, PnP, vendor, site-packages) are `detectTestInfraChanges`. Pinned by "E1".."E4",
//       "P27 ...", "I-A ...", "a baseline with no scripts copy is flagged...", and test-infra.test.ts "P27 ...".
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
//     fails `test_infra_changed` (P27): a goal that adds a dependency cannot verify. Approve it with a check that does
//     not depend on worker-changed dependencies, or run it unverified.
//   - Not detected (check authors must lock what `run` executes): scripts called indirectly by `run`, Makefile, justfile,
//     custom-named setup files, tsconfig paths, other ecosystems (test-infra.ts header).
//   - In-process forgery: the locked test imports worker source, so worker code inside the test process can write
//     `/out/junit.xml` itself (docker-sandbox.ts `readJUnit`). No glob closes it. An executable check proves "the tests
//     the approver saw passed in a clean sandbox", not that the worker's code is honest; `verified` means no more.
//   - `lock.payload.baseline.manifestSha256` is checked only when it is a sha256 hex string; what the lock builder
//     writes there is decided in D4 (the baseline is captured after the lock, so it may stay a placeholder).
//   - A locked file is stored as UTF-8 text, so a non-UTF-8 fixture does not round-trip byte-exact: see the
//     evidence-store.ts header ("putLockedFile stores UTF-8 text"), not here.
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
import {
  type EvidenceStore,
  PACKAGE_MANIFESTS_BASELINE,
  WORKSPACE_BASELINE,
} from './evidence-store';
import { runHttpCheck } from './http-check';
import { type JUnitSummary, judgeTestReport, parseJUnit } from './junit';
import { LockViolationError, verifyLock } from './lock';
import { compareListings, parseListing } from './manifest-listing';
import { evaluateMatcher } from './matcher';
import type { JudgeInput, JudgePanel } from './panel';
import { evaluateApproval } from './review-service';
import type { CheckRunPlan, CheckRunResult, CheckSandbox } from './sandbox';
import { checkStrength, DEFAULT_TIMEOUT_SEC } from './spec';
import { compileSqlCheck, SQL_DSN_ENV } from './sql-check';
import {
  detectTestInfraChanges,
  isPackageJsonPath,
  type PackageManifest,
  type PackageSnapshot,
  packageManifestChanges,
  parsePackageManifest,
  resolveLinkTarget,
} from './test-infra';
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

/** Total characters of evidence handed to one judge call (each block is tailed to 30k by the panel). */
export const MAX_JUDGE_EVIDENCE_CHARS = 90_000;
const FAILURE_TAIL_CHARS = 600;
const SECRET_REF = /^\$\{secrets:([A-Za-z0-9_./-]+)\}$/;

const BaselineSchema = z.object({
  v: z.literal(1),
  gitHead: z.string().nullable(),
  listing: z.string(),
});

const PackagesSchema = z.object({
  v: z.literal(2),
  packages: z.record(z.string(), z.string()),
  links: z.record(z.string(), z.string().nullable()).optional(),
});

const SHA256_HEX = /^[0-9a-f]{64}$/i;
/** The sandbox answers at most this many paths per `readFiles` call (docker-sandbox.ts MAX_READ_PATHS). */
const READ_CHUNK = 100;

type Cause = 'workspace' | 'limit' | 'infra';

interface Ctx {
  goal: Goal;
  attemptN: number;
  lock: GoalCheckLock;
  signal: AbortSignal;
  /** Rows THIS call created, the only evidence `buildVerdict` sees. */
  rows: Map<string, EvidenceRow>;
  /** Every resolved secret of every check this call ran, under a unique label: the final redaction pass scrubs them all. */
  secrets: Map<string, string>;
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

  /** `sandbox.readFiles` in chunks the sandbox accepts; results come back in request order. */
  async function readChunked(
    ws: string,
    paths: readonly string[],
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<CheckSandbox['readFiles']>>> {
    const out: Awaited<ReturnType<CheckSandbox['readFiles']>> = [];
    for (let at = 0; at < paths.length; at += READ_CHUNK) {
      out.push(...(await sandbox.readFiles(ws, paths.slice(at, at + READ_CHUNK), signal)));
    }
    return out;
  }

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
    if (baselineRow(goal.id, WORKSPACE_BASELINE)) return; // once: a second capture could only move the baseline
    const signal = new AbortController().signal;
    const ws = deps.workspaceFor(goal.personalityId);
    const m = await sandbox.manifest(ws, signal);
    // manifest() accepts an empty tree (the worker's live tree can be emptied); a BASELINE cannot be empty,
    // it is what every later listing is compared with (manifest-listing.ts parseListing).
    if (m.listing === '') throw new Error('workspace is empty: no baseline can be captured');

    // Every package.json (outside node_modules) as the runner read it, parsed now, compared at verify (P22, P27).
    // Written BEFORE the manifest row: the manifest row is the "captured" marker, so a crash between the two
    // leaves a goal whose capture is simply redone.
    if (!baselineRow(goal.id, PACKAGE_MANIFESTS_BASELINE)) {
      // A symlinked package.json is read through its target (the sandbox refuses to read a symlink itself);
      // `links` remembers where, so an edit of the target at verify time is compared too.
      const sources = new Map<string, string>();
      const links: Record<string, string | null> = {};
      for (const e of parseListing(m.listing)) {
        if (!isPackageJsonPath(e.path)) continue;
        if (e.type === 'f') sources.set(e.path, e.path);
        else if (e.type === 'l') {
          const target = resolveLinkTarget(e.path, e.digest);
          links[e.path] = target;
          if (target !== null) sources.set(e.path, target);
        }
      }
      const read = await readChunked(ws, [...new Set(sources.values())], signal);
      const byPath = new Map(read.map((x) => [x.path, x]));
      const packages: Record<string, PackageManifest> = {};
      for (const [p, from] of sources) {
        const f = byPath.get(from);
        packages[p] =
          f !== undefined && 'content' in f ? parsePackageManifest(f.content) : 'unparsable';
      }
      const manifests = JSON.stringify({ v: 2, packages, links });
      await evidence.putLockedFile({
        goalId: goal.id,
        path: '(package.json manifests baseline)',
        text: manifests,
        sha256: sha256Hex(manifests),
        criterionId: PACKAGE_MANIFESTS_BASELINE,
        maxBytes: Number.MAX_SAFE_INTEGER,
      });
    }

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

  /** The FIRST baseline row of a kind: appended rows can never override it. */
  function baselineRow(goalId: string, criterionId: string): EvidenceRow | null {
    return (
      store
        .listEvidence(goalId, { criterionId })
        .find((r) => r.kind === 'baseline' && r.purgedAt === null) ?? null
    );
  }

  async function readBaselineJson(row: EvidenceRow, what: string): Promise<unknown> {
    const read = await evidence.read(row, { operator: true });
    if (!('text' in read)) throw new LockViolationError(`${what}: ${read.refused}`);
    try {
      return JSON.parse(read.text);
    } catch {
      throw new LockViolationError(`${what} is not valid JSON`);
    }
  }

  async function readBaseline(goalId: string): Promise<
    | {
        gitHead: string | null;
        listing: string;
        /** Null when no package.json copy exists: verify then fails closed (test_infra_changed). */
        manifests: PackageSnapshot | null;
      }
    | 'missing'
  > {
    const row = baselineRow(goalId, WORKSPACE_BASELINE);
    if (!row) return 'missing';
    const parsed = BaselineSchema.safeParse(await readBaselineJson(row, 'workspace baseline'));
    if (!parsed.success) throw new LockViolationError('workspace baseline has the wrong shape');
    const manifestsRow = baselineRow(goalId, PACKAGE_MANIFESTS_BASELINE);
    let manifests: PackageSnapshot | null = null;
    if (manifestsRow) {
      const s = PackagesSchema.safeParse(
        await readBaselineJson(manifestsRow, 'package.json manifests baseline'),
      );
      if (!s.success)
        throw new LockViolationError('package.json manifests baseline has the wrong shape');
      manifests = s.data;
    }
    return { gitHead: parsed.data.gitHead, listing: parsed.data.listing, manifests };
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
          // the checks ran against (decisions P25 amendment 3).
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
          infra = await testInfraReasons(ctx, ws, d.changedPaths, baseline.manifests);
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
  ): Promise<string[]> {
    return detectTestInfraChanges({
      changedPaths,
      lockFiles: ctx.lock.payload.lockedFiles.map((f) => f.path),
      packageReasons: await packageReasons(ctx, ws, changedPaths, snapshot),
    });
  }

  /**
   * P22, P27: each package.json whose listing entry changed (added, edited or deleted: the content-hash
   * listing of P20 proves every other one byte-identical to the baseline) is re-read and its parsed
   * manifest, minus the metadata allowlist, compared with the baseline copy. The diff text is never
   * consulted. A missing baseline copy or an unreadable file fails closed.
   * Pinned by verifier.test.ts E1-E4, "P27 ...", "I-A ..." and "a baseline with no scripts copy".
   */
  async function packageReasons(
    ctx: Ctx,
    ws: string,
    changedPaths: readonly string[],
    snapshot: PackageSnapshot | null,
  ): Promise<string[]> {
    if (snapshot === null) return ['package.json manifests baseline is missing'];
    const paths = [...new Set(changedPaths.filter(isPackageJsonPath))];
    const reasons: string[] = [];
    // Symlinked package.json: an edit of the target changes the manifest the link stands for.
    const changedKeys = new Set(
      changedPaths.map((p) => resolveLinkTarget('package.json', p)?.toLowerCase()),
    );
    const viaLink = new Map<string, string>();
    for (const [link, target] of Object.entries(snapshot.links ?? {})) {
      if (target === null) {
        reasons.push(`package.json symlink target cannot be followed: ${link}`);
      } else if (!paths.includes(link) && changedKeys.has(target.toLowerCase())) {
        viaLink.set(link, target);
      }
    }
    const toRead = [...new Set([...paths, ...viaLink.values()])];
    const current = new Map<string, string | null>();
    if (toRead.length > 0) {
      const byPath = new Map((await readChunked(ws, toRead, ctx.signal)).map((x) => [x.path, x]));
      const note = (name: string, from: string) => {
        const f = byPath.get(from);
        if (f !== undefined && 'content' in f) current.set(name, f.content);
        else if (f !== undefined && f.error === 'missing') current.set(name, null);
        else reasons.push(`package.json could not be read: ${name}`);
      };
      for (const p of paths) note(p, p);
      for (const [link, target] of viaLink) note(link, target);
    }
    return [...reasons, ...packageManifestChanges({ baseline: snapshot, current })];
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

  /**
   * Runs one check and returns its outcome with `detail` and `gap` redacted: the exact resolved secret
   * values this check used, then token shapes. Details hold matcher output, setup stderr and thrown error
   * text, and they reach the verdict, goals.db, the web UI and the worker's retry message.
   * Pinned by verifier.test.ts "detail strings are redacted".
   */
  async function runCheck(
    ctx: Ctx,
    c: ExecutableCheck,
    ws: string,
    lockedRows: readonly EvidenceRow[],
  ): Promise<CheckResult> {
    const secretValues = new Map<string, string>();
    // Every check's resolved secrets join the call-wide map, so the final pass scrubs check A's secret out of check B's text.
    const keep = () => {
      for (const [label, value] of secretValues) {
        let name = label;
        for (let n = 2; ctx.secrets.has(name) && ctx.secrets.get(name) !== value; n++) {
          name = `${label.slice(0, 60)}_${n}`;
        }
        ctx.secrets.set(name, value);
      }
    };
    const clean = (r: CheckResult): CheckResult => ({
      outcome: { ...r.outcome, detail: evidence.redactText(r.outcome.detail, secretValues) },
      ...(r.gap === undefined ? {} : { gap: evidence.redactText(r.gap, secretValues) }),
    });
    if (ctx.signal.aborted) return clean(unverifiable(c, abortDetail(ctx)));
    try {
      let result: CheckResult;
      try {
        result = await runCheckInner(ctx, c, ws, lockedRows, secretValues);
      } finally {
        keep();
      }
      // An abort mid-check is not a judgement of the check.
      if (ctx.signal.aborted && result.outcome.status !== 'pass') {
        return clean(unverifiable(c, abortDetail(ctx), result.outcome.evidenceIds));
      }
      return clean(result);
    } catch (err) {
      if (err instanceof LockViolationError) throw err;
      if (ctx.signal.aborted) return clean(unverifiable(c, abortDetail(ctx)));
      deps.logger.warn('goal verifier: a check could not be run', {
        goalId: ctx.goal.id,
        checkId: c.id,
        err,
      });
      return clean(unverifiable(c, `the check could not be run: ${errText(err)}`));
    }
  }

  async function runCheckInner(
    ctx: Ctx,
    c: ExecutableCheck,
    ws: string,
    lockedRows: readonly EvidenceRow[],
    secretValues: Map<string, string>,
  ): Promise<CheckResult> {
    // P24: the images are the ones the lock recorded, never current config.
    const lockedImages = ctx.lock.payload.sandbox;
    switch (c.kind) {
      case 'http':
        return runHttp(ctx, c, secretValues);
      case 'file':
        return runFile(ctx, c, ws);
      case 'sql': {
        const image = lockedImages.imagesByDriver[c.driver];
        if (image === undefined) {
          return unverifiable(c, `the lock records no check image for the ${c.driver} driver`);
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
          image: lockedImages.image,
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
        // P25: a worker must not dodge a fail by breaking the report, so a missing report is a FAIL unless
        // our own docker cp result says the verifier could not fetch it (junitCause infra|limit, decided
        // from exit codes and the tar entry type, never worker text: P26). workspace or no cause is the
        // check's own doing.
        if (r.junit === null) {
          // A failing exit is a definite fail whatever the report says (P25 amendment 2); only a clean exit
          // with a report we could not fetch is the verifier's own problem.
          if (r.exitCode !== 0)
            return failed(c, `exit code ${r.exitCode}; the junit report is missing`, rows);
          if (r.junitCause === 'infra' || r.junitCause === 'limit') {
            return unverifiable(c, `the junit report could not be read (${r.junitCause})`, ids);
          }
          return failed(c, 'the junit report is missing', rows);
        }
        const parsed = parseJUnit(r.junit, deps.junitMaxBytes);
        if ('error' in parsed) {
          // The same size cap the sandbox applies (junitCause 'limit'): a clean exit is the verifier's own
          // limit (unverifiable), a failing exit is still the check's own fail (P25 amendment 2).
          if ('limit' in parsed && parsed.limit) {
            return r.exitCode === 0
              ? unverifiable(
                  c,
                  'the junit report could not be read (limit): over the size cap',
                  ids,
                )
              : failed(
                  c,
                  `exit code ${r.exitCode}; the junit report is over the size cap (limit)`,
                  rows,
                );
          }
          return failed(c, `the junit report does not parse: ${parsed.error}`, rows);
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
