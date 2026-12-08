// ---------------------------------------------------------------------------
// Verifier-first goals: how a terminal goal was verified
// ---------------------------------------------------------------------------

/**
 * The honest label on a terminal goal. Stamped by `GoalRunner.judgeAttempt`
 * (extensions/goal-runner/src/index.ts) on the `completed` and `exhausted`
 * transitions only; every other transition leaves it NULL.
 *
 * - `verified`      checks locked and run in a sandbox
 * - `verified_host` checks locked and run on the host
 * - `human`         a person accepted the result
 * - `unverified`    no acceptance criteria; only the implicit goal check judged it
 * - `legacy`        an acceptance spec authored before verifier-first goals
 */
export type VerificationLevel = 'verified' | 'verified_host' | 'human' | 'unverified' | 'legacy';

// ---------------------------------------------------------------------------
// Check schema (D1)
// ---------------------------------------------------------------------------

/** The five kinds the runner executes itself (everything except the judged rubric). */
export const EXECUTABLE_CHECK_KINDS = ['test', 'command', 'http', 'sql', 'file'] as const;

export type CheckKind = (typeof EXECUTABLE_CHECK_KINDS)[number];

export function isExecutableCheckKind(x: unknown): x is CheckKind {
  return typeof x === 'string' && (EXECUTABLE_CHECK_KINDS as readonly string[]).includes(x);
}

export type SecretRefString = `\${secrets:${string}}`;

/**
 * Evaluated by the RUNNER on captured bytes, never by a shell inside the sandbox.
 * Enforcer: `evaluateMatcher` in extensions/goal-verifier/src/matcher.ts (pinned by matcher.test.ts).
 */
export type Matcher =
  | { op: 'equals'; value: string; trim?: boolean }
  | { op: 'contains'; value: string }
  | { op: 'not_contains'; value: string }
  | { op: 'regex'; pattern: string; flags?: 'i' | 'm' | 'im' }
  | { op: 'json_equals'; path: string; value: string | number | boolean | null }
  | { op: 'number'; cmp: '==' | '!=' | '<' | '<=' | '>' | '>='; value: number; path?: string };

interface CheckBase {
  id: string;
  description: string;
  kind: CheckKind;
  timeoutSec?: number;
  baseline?: 'fail_to_pass' | 'pass_to_pass' | 'any';
}

export interface TestCheck extends CheckBase {
  kind: 'test';
  run: string;
  lockFiles: string[];
  report: 'junit' | 'exit_code';
  /** Absent means `none`. A test that installs dependencies on the fresh checkout needs `egress`. */
  network?: 'none' | 'egress';
  minPassed?: number;
  requiredTests?: string[];
}

export interface CommandCheck extends CheckBase {
  kind: 'command';
  run: string;
  expectExit?: number;
  stdout?: Matcher;
  stderr?: Matcher;
  network?: 'none' | 'egress';
  env?: Record<string, SecretRefString>;
  workspace?: 'snapshot' | 'readonly';
  lockFiles?: string[];
}

export interface HttpCheck extends CheckBase {
  kind: 'http';
  method: 'GET' | 'HEAD' | 'POST';
  url: string;
  headers?: Record<string, string | SecretRefString>;
  body?: string;
  expectStatus: number | number[];
  body_match?: Matcher;
  allowPrivateNetwork?: boolean;
}

export interface SqlCheck extends CheckBase {
  kind: 'sql';
  driver: 'postgres' | 'sqlite' | 'clickhouse' | 'mysql';
  dsn: SecretRefString;
  query: string;
  expect: Matcher;
}

export interface FileCheck extends CheckBase {
  kind: 'file';
  path: string;
  exists: boolean;
  content?: Matcher;
  maxBytes?: number;
}

export type ExecutableCheck = TestCheck | CommandCheck | HttpCheck | SqlCheck | FileCheck;

export interface RubricItem {
  id: string;
  description: string;
  weight: number;
  evidence: Array<'diff' | 'check_results' | 'worker_summary' | `files:${string}`>;
}

export interface VerifierSpec {
  version: 1;
  checks: ExecutableCheck[];
  rubric: RubricItem[];
  threshold: number;
}

export type CheckStrength = 'strong' | 'weak';

/**
 * Weighted mean of rubric scores. `noWeight` is the answer when the weights sum to nothing (no
 * items, or all zero): the legacy judge counts that as met (1), the verifier-first verdict counts
 * a non-empty rubric with no weight as unmet (0). One implementation for both callers:
 * extensions/goal-runner judge.ts and extensions/goal-verifier verdict.ts.
 */
export function weightedScore(
  items: ReadonlyArray<{ weight: number; score: number }>,
  noWeight: number,
): number {
  let total = 0;
  let sum = 0;
  for (const it of items) {
    total += it.weight;
    sum += it.weight * it.score;
  }
  return total > 0 ? sum / total : noWeight;
}

export type ApprovalTier = 'T0' | 'T1' | 'T2';

// ---------------------------------------------------------------------------
// Lock (D3)
// ---------------------------------------------------------------------------

/** What `payloadSha256` is computed over (canonical JSON). */
export interface LockPayload {
  v: 1;
  goalId: string;
  goalTextSha256: string;
  spec: VerifierSpec;
  lockedFiles: Array<{ path: string; sha256: string; bytes: number }>;
  baseline: { gitHead: string | null; manifestSha256: string };
  sandbox: { image: string; imagesByDriver: Record<string, string> };
  judge: { panel: Array<{ alias: string; family: string }> };
  tier: ApprovalTier;
}

// ---------------------------------------------------------------------------
// Drafts, locks, evidence, reviews (store contract)
// ---------------------------------------------------------------------------

export interface GoalCheckDraft {
  goalId: string;
  rev: number;
  spec: VerifierSpec;
  draftSha256: string;
  draftedBy: 'agent' | 'creator' | 'operator';
  notes: string | null;
  createdAt: number;
}

export interface GoalCheckLock {
  goalId: string;
  payload: LockPayload;
  payloadSha256: string;
  approvedBy: string;
  approvedVia: GoalReviewVia;
  tier: ApprovalTier;
  approvedAt: number;
}

export type EvidenceKind =
  | 'check_stdout'
  | 'check_stderr'
  | 'junit'
  | 'diff'
  | 'manifest'
  | 'http_response'
  | 'sql_result'
  | 'judge_rationale'
  | 'worker_summary'
  | 'worker_artifact'
  | 'screenshot'
  | 'human_decision'
  | 'lock_payload'
  | 'baseline';

export interface EvidenceRow {
  id: string;
  goalId: string;
  attemptN: number | null;
  criterionId: string | null;
  kind: EvidenceKind;
  producer: 'runner' | 'judge' | 'worker' | 'human';
  contentSha256: string;
  bytes: number;
  mime: string;
  redacted: boolean;
  truncated: boolean;
  createdAt: number;
  purgedAt: number | null;
}

export interface JudgeVote {
  alias: string;
  family: string;
  met: boolean | null;
  score: number | null;
  rationale: string;
  evidenceIds: string[];
  error?: string;
}

/** Every kind a review row can carry; the user-facing decision is the first three. */
export type GoalReviewKind =
  | 'accept'
  | 'reject'
  | 'retry'
  | 'approve_checks'
  | 'reject_checks'
  | 'reopen';

export type GoalReviewVia = 'web' | 'cli' | 'channel' | 'creator' | 'auto_t0';

/**
 * The `via` of a review ROW. `mission_yolo`: a review the mission decided itself while YOLO held
 * (`createGoalChecksApprover`, packages/wiring). It is a review-row `via` only: a check lock keeps
 * `GoalReviewVia` (`goal_check_locks.approved_via` has its own CHECK).
 */
export type GoalReviewRowVia = GoalReviewVia | 'mission_yolo';

/** What a person submits on a `needs_review` goal. */
export type GoalReviewDecision = {
  kind: 'accept' | 'reject' | 'retry';
  note: string;
  decidedBy: string;
  via: 'web' | 'cli' | 'channel';
};

export interface GoalReviewRecord {
  kind: GoalReviewKind;
  note: string;
  decidedBy: string;
  via: GoalReviewRowVia;
}

/** Implemented by `SQLiteGoalStore`; kept off `GoalStore` so other implementers keep compiling (D14). */
export interface GoalVerificationStore {
  saveDraft(input: Omit<GoalCheckDraft, 'rev' | 'createdAt'>): GoalCheckDraft;
  latestDraft(goalId: string): GoalCheckDraft | null;
  /**
   * Write-once. Enforced by `SQLiteGoalStore.lockChecks` (INSERT only; a second call throws
   * `GoalAlreadyLockedError`) and the triggers `goal_check_locks_no_update` / `_no_delete`;
   * pinned by test "R1 lock is write-once" (extensions/goal-store verification-store.test.ts).
   */
  lockChecks(lock: Omit<GoalCheckLock, 'approvedAt'>): GoalCheckLock;
  getLock(goalId: string): GoalCheckLock | null;
  appendEvidence(row: Omit<EvidenceRow, 'id' | 'createdAt' | 'purgedAt'>): EvidenceRow;
  listEvidence(goalId: string, opts?: { attemptN?: number; criterionId?: string }): EvidenceRow[];
  markEvidencePurged(ids: readonly string[], at: number): void;
  recordReview(goalId: string, attemptN: number | null, r: GoalReviewRecord): void;
  listReviews(goalId: string): Array<GoalReviewRecord & { attemptN: number | null; at: number }>;
}
