import type { ApprovalTier, JudgeVote, VerificationLevel, VerifierSpec } from './goal-verifier';

// ---------------------------------------------------------------------------
// Goal status
// ---------------------------------------------------------------------------

export type GoalStatus =
  | 'planning'
  | 'running'
  | 'judging'
  | 'retrying'
  | 'needs_clarification'
  | 'completed'
  | 'exhausted'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'awaiting_approval'
  | 'needs_review';

/**
 * Every `GoalStatus`, for exhaustive iteration. The `Record` below makes a missing
 * member a compile error.
 */
const GOAL_STATUS_RECORD: Record<GoalStatus, true> = {
  planning: true,
  running: true,
  judging: true,
  retrying: true,
  needs_clarification: true,
  completed: true,
  exhausted: true,
  failed: true,
  cancelled: true,
  interrupted: true,
  awaiting_approval: true,
  needs_review: true,
};
export const KNOWN_GOAL_STATUSES = Object.keys(GOAL_STATUS_RECORD) as readonly GoalStatus[];

/**
 * Statuses whose run loop is still alive, so a steer (and an ask) is accepted: `GoalRunner.steer`
 * (extensions/goal-runner/src/index.ts) refuses every other status.
 */
export const GOAL_LIVE_STATUSES: readonly GoalStatus[] = ['running', 'judging', 'retrying'];

// ---------------------------------------------------------------------------
// AcceptanceSpec — captured at intake, immutable during the run
// ---------------------------------------------------------------------------

export interface AcceptanceCheck {
  id: string;
  description: string;
  /** Shell command or pattern match that must exit 0 / match. */
  command?: string;
}

export interface AcceptanceRubric {
  id: string;
  description: string;
  weight: number;
}

export interface AcceptanceSpec {
  checks: AcceptanceCheck[];
  rubric: AcceptanceRubric[];
  /** Weighted rubric score threshold for convergence. Default 0.8. */
  threshold: number;
}

// ---------------------------------------------------------------------------
// Verdict — emitted by the Judge after each attempt
// ---------------------------------------------------------------------------

export interface CriterionResult {
  id: string;
  /** true for checks, 0–1 for rubric items */
  pass?: boolean;
  score?: number;
  evidence: string;
  gap?: string;
  /**
   * How a check was settled. `'substring'` is the no-judge fallback for a
   * check without a command (the output contains the description verbatim) —
   * it almost never passes, so its score carries no progress signal and the
   * goal runner never treats it as a plateau (`isPlateau`,
   * extensions/goal-runner/src/index.ts). Set by `judge()` in
   * extensions/goal-runner/src/judge.ts. Absent on verdicts persisted before
   * this field existed and on rubric items.
   */
  method?: 'command' | 'llm' | 'substring' | 'sandbox' | 'panel' | 'human';
  /** Evidence rows backing this result (`goal_evidence.id`). */
  evidenceIds?: string[];
  status?: 'pass' | 'fail' | 'contested' | 'unverifiable';
  strength?: 'strong' | 'weak';
  judges?: JudgeVote[];
}

export interface Verdict {
  score: number;
  perCriterion: CriterionResult[];
  verification?: VerificationLevel;
  /** SHA-256 of the lock payload this verdict was judged under. */
  lockSha256?: string;
  flags?: string[];
}

// ---------------------------------------------------------------------------
// Goal attempt — one row per convergence-loop iteration
// ---------------------------------------------------------------------------

export interface GoalAttempt {
  id: string;
  goalId: string;
  n: number;
  sessionKey: string;
  outputMd: string | null;
  artifacts: unknown | null;
  verdict: Verdict | null;
  strategyUsed: 'first' | 'patch' | 'pivot';
  costUsd: number | null;
  traceId: string | null;
  startedAt: number;
  completedAt: number | null;
}

// ---------------------------------------------------------------------------
// Goal
// ---------------------------------------------------------------------------

export type GoalOrigin = 'web' | 'cli' | string;

export interface Goal {
  id: string;
  userId: string;
  personalityId: string;
  origin: GoalOrigin;
  sourceSession: string | null;
  title: string;
  goalText: string;
  acceptanceCriteria: AcceptanceSpec | null;
  /** The plan produced by the mandatory planning phase, as free-form markdown.
   *  Null until planning completes (or when the runner is wired without a
   *  planning callback, e.g. store-only / test construction). */
  planMd: string | null;
  status: GoalStatus;
  maxAttempts: number;
  maxCostUsd: number | null;
  deadline: string | null;
  outputMd: string | null;
  outputPartial: string | null;
  errorText: string | null;
  startedAt: number;
  completedAt: number | null;
  resumeCount: number;
  turnCount: number | null;
  toolCount: number | null;
  tokenCount: number | null;
  costUsd: number | null;
  maxToolCallsPerTurn?: number;
  maxIdenticalToolCalls?: number;
  allowDangerousToolCalls?: boolean;
  maxRecoveryAttempts?: number;
  /** How the terminal result was verified; null until a `completed`/`exhausted` transition stamps it. */
  verificationLevel?: VerificationLevel | null;
  /**
   * The workspace commit the goal was verified at (`verified` level only); null when none was
   * recorded. `pr_merge` / `git_merge` refuse a head that differs from it.
   */
  verifiedSha?: string | null;
  /** The creator's verify flag; null/absent means decide by the size threshold. */
  verify?: boolean | null;
}

// ---------------------------------------------------------------------------
// Goal event — structural events for the journey graph
// ---------------------------------------------------------------------------

export type GoalEventType =
  | 'run_start'
  | 'plan_start'
  | 'plan_ready'
  | 'attempt_start'
  | 'turn_text'
  | 'tool_start'
  | 'tool_end'
  | 'steer'
  | 'usage'
  | 'complete_attempt'
  | 'complete_rejected'
  | 'error'
  | 'done'
  | 'checks_drafted'
  | 'checks_locked'
  | 'verify_start'
  | 'verify_done'
  | 'review_requested'
  | 'review_decided'
  | 'lock_violation'
  | 'review_started';

export interface GoalEvent {
  id: number;
  goalId: string;
  seq: number;
  eventType: GoalEventType;
  payload: Record<string, unknown>;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// GoalStore — persistence contract
// ---------------------------------------------------------------------------

export interface CreateGoalInput {
  userId: string;
  personalityId: string;
  origin: GoalOrigin;
  sourceSession?: string | null;
  title: string;
  goalText: string;
  acceptanceCriteria?: AcceptanceSpec | null;
  maxAttempts?: number;
  maxCostUsd?: number | null;
  deadline?: string | null;
  maxToolCallsPerTurn?: number;
  maxIdenticalToolCalls?: number;
  allowDangerousToolCalls?: boolean;
  maxRecoveryAttempts?: number;
  verify?: boolean;
  /** Creator-authored checks; saved as draft rev 1 before the lock. */
  verifierSpec?: VerifierSpec;
}

export interface GoalStore {
  create(input: CreateGoalInput): Goal;
  get(id: string): Goal | null;
  list(opts?: { userId?: string; status?: GoalStatus; limit?: number }): Goal[];
  /** Lookup of the goal keyed by (`origin`, `sourceSession`); optional (additive): a store without it is scanned with `list`. */
  findBySourceSession?(origin: string, sourceSession: string): Goal | null;
  updateStatus(
    id: string,
    status: GoalStatus,
    extra?: Partial<
      Pick<
        Goal,
        | 'outputMd'
        | 'outputPartial'
        | 'errorText'
        | 'completedAt'
        | 'turnCount'
        | 'toolCount'
        | 'tokenCount'
        | 'costUsd'
        | 'planMd'
        | 'verificationLevel'
        | 'verifiedSha'
      >
    >,
  ): void;
  appendEvent(goalId: string, eventType: GoalEventType, payload: Record<string, unknown>): void;
  getEvents(goalId: string): GoalEvent[];
  /**
   * The newest event of `goalId` whose type is one of `types` (by `seq`), or null. Optional (additive):
   * a store without it is read with `getEvents`. The mission page's goal phase reads it every poll.
   */
  latestEventOf?(goalId: string, types: readonly GoalEventType[]): GoalEvent | null;
  saveAttempt(attempt: Omit<GoalAttempt, 'id'>): GoalAttempt;
  updateAttempt(
    goalId: string,
    n: number,
    patch: Partial<Pick<GoalAttempt, 'verdict' | 'outputMd' | 'costUsd' | 'completedAt'>>,
  ): void;
  getAttempts(goalId: string): GoalAttempt[];
  incrementResumeCount(id: string): void;
}

// ---------------------------------------------------------------------------
// Hook payload for before_goal_complete (claiming hook)
// ---------------------------------------------------------------------------

export interface BeforeGoalCompletePayload {
  goalId: string;
  summary: string;
  outputMd: string;
  acceptanceCriteria: AcceptanceSpec | null;
}

export interface BeforeGoalCompleteResult {
  /** true = this handler rejects the completion (claiming semantics). */
  handled: boolean;
  /** Why the completion was rejected. Required when handled is true. */
  reason?: string;
}

// ---------------------------------------------------------------------------
// Goal notification payloads (void hooks)
// ---------------------------------------------------------------------------

export interface GoalCompletedPayload {
  goalId: string;
  title: string;
  summary: string;
  outputMd: string;
  origin: GoalOrigin;
  personalityId: string;
  costUsd: number | null;
  durationMs: number;
}

export interface GoalFailedPayload {
  goalId: string;
  title: string;
  errorText: string | null;
  outputPartial: string | null;
  origin: GoalOrigin;
  personalityId: string;
}

export interface GoalExhaustedPayload {
  goalId: string;
  title: string;
  bestAttemptOutput: string | null;
  verdict: Verdict | null;
  origin: GoalOrigin;
  personalityId: string;
}

export interface GoalNeedsClarificationPayload {
  goalId: string;
  reason: string;
}

export interface GoalAwaitingHumanPayload {
  goalId: string;
  title: string;
  origin: GoalOrigin;
  personalityId: string;
  kind: 'approve_checks' | 'review';
  reason: string;
  tier?: ApprovalTier;
}
