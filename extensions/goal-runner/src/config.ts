// Configuration and store types of `GoalRunner`.
//
// Split out of index.ts to hold the source-size gate; index.ts re-exports the public types.
import type {
  AgentEvent,
  Goal,
  GoalCheckLock,
  GoalOrigin,
  GoalReviewRecord,
  GoalStatus,
  GoalStore,
  HookRegistry,
  Logger,
  SteerSink,
} from '@ethosagent/types';
import type { OnGoalEnded } from './ended';
import type { CheckJudge, CommandResult } from './judge';
import type { GoalVerifierPort } from './verifier-port';
import type { GoalWorkspacePort } from './workspace-port';

/** Lease cadence, mirroring job-runner's defaults: a live runner beats every
 *  30s, and recovery waits three missed beats before calling a goal orphaned. */
export const DEFAULT_HEARTBEAT_MS = 30_000;
export const DEFAULT_STALE_MS = 90_000;

/**
 * The store a runner executes against: the `GoalStore` contract plus the
 * ownership lease `recoverOrphans` depends on. `SQLiteGoalStore`
 * (extensions/goal-store) implements it; declared here, by its one consumer,
 * rather than widening the shared contract.
 */
/** A deny's audit, written in the same transaction as the cancel: the review row and its `review_decided` payload. */
export interface CancelDecision {
  attemptN: number | null;
  record: GoalReviewRecord;
  payload: Record<string, unknown>;
}

export interface LeasedGoalStore extends GoalStore {
  // `owner` below is ONE RUN's lease (`<runnerId>:<runSeq>`, see `RunController`),
  // not the runner's: a run superseded by a resume on the same runner must fail
  // these checks exactly like one superseded by another process.
  /** Record `owner` as the run executing the goal, with a fresh heartbeat. */
  claimGoal(goalId: string, owner: string): void;
  /** Atomically resume a `failed` / `cancelled` / `interrupted` goal for the run
   *  `owner`: status `running`, resume count +1, lease taken. False when the goal
   *  was not resumable — e.g. another process resumed it first. */
  resumeGoal(goalId: string, owner: string): boolean;
  /** Atomically move an `awaiting_approval` goal to `running` under the lease `owner`.
   *  False when the goal is in any other status (so a second approval resumes nothing). */
  resumeAwaitingApproval(goalId: string, owner: string): boolean;
  /** Claim an `interrupted` / `needs_clarification` goal for an operator's check drafting (`ethos goals checks draft`):
   *  `running`, resume count +1, lease taken, in one conditional UPDATE. `fromParked` also claims an `awaiting_approval` goal
   *  (the caller, `preflightDraft`, proved it has no draft). Optional: a store without it makes drafting `unavailable`. */
  resumeForDrafting?(goalId: string, owner: string, fromParked?: boolean): boolean;
  /** End `owner`'s drafting run without parking: status back to `status` (the one `resumeForDrafting` claimed it from) and the
   *  lease dropped in ONE conditional UPDATE. False when the goal was cancelled or another run holds it. Optional like
   *  `resumeForDrafting`: a store without it makes drafting `unavailable`. */
  restoreAfterDrafting?(goalId: string, owner: string, status: GoalStatus): boolean;
  /** The run `owner` parks its goal on a person: `awaiting_approval` and the lease dropped in ONE
   *  write, plus `parkEvent` (a `checks_drafted` payload) in the same transaction when given. False
   *  when the goal was cancelled or another run holds it. */
  parkGoal(goalId: string, owner: string, parkEvent?: Record<string, unknown>): boolean;
  /** Cancel a goal only while it is `awaiting_approval`; false for any other status. */
  cancelAwaitingApproval(goalId: string): boolean;
  /** `cancelAwaitingApproval` plus the deny's review row and `review_decided` event in one transaction (`ReviewGoalStore`). Optional: without it a deny that carries a decision is refused. */
  cancelWithDecision?(goalId: string, d: CancelDecision): boolean;
  /** Refresh `owner`'s heartbeat. False — and nothing written — when the goal was
   *  cancelled (by anyone) or another run holds its lease: the run must stop. */
  heartbeatGoal(goalId: string, owner: string): boolean;
  /** Status write for the run `owner` is executing; refused (false) once the goal
   *  is cancelled or held by another run, so a stopped run never overwrites it. */
  updateRunStatus(
    goalId: string,
    owner: string,
    status: GoalStatus,
    extra?: Parameters<GoalStore['updateStatus']>[2],
  ): boolean;
  /** Interrupt every active goal whose lease is older than `staleMs`; returns their ids. */
  interruptStale(staleMs: number): string[];
  /**
   * The goal's write-once check lock (`SQLiteGoalStore`, verifier-first goals). Absent on a store
   * without one: every goal then judges on the legacy path.
   */
  getLock?(goalId: string): GoalCheckLock | null;
}

/** `goals.verifier.mode`. Anything but `off` makes the planning turn draft checks. */
export type GoalRunnerVerifierMode = 'off' | 'optional' | 'required';

export interface GoalRunnerConfig {
  store: LeasedGoalStore;
  /** Verifier-first goals (`goals.verifier.mode`). Absent or `off`: the planning prompt is unchanged. */
  verifierMode?: GoalRunnerVerifierMode;
  /** The verifier-first port (./verifier-port). Absent: no approval park, no check rendering. */
  verifier?: GoalVerifierPort;
  /** This runner's id — the prefix of every run lease it takes. Defaults to a random UUID. */
  ownerId?: string;
  /** How often a live run's lease is refreshed. Default 30s. */
  heartbeatMs?: number;
  /** How old a lease must be before `recoverOrphans` treats its goal as orphaned. Default 90s. */
  staleMs?: number;
  maxTurnsSafetyValve?: number;
  hooks?: HookRegistry;
  /** Loop-bearing attempt runner. When absent the runner records the run_start
   *  event and returns (store-only construction). Wired in build-agent-loop to
   *  AgentLoop.run(). */
  runAttempt?: (
    sessionKey: string,
    firstMessage: string,
    opts: {
      abortSignal: AbortSignal;
      steerSink?: SteerSink;
      personalityId?: string;
      userId?: string;
      maxToolCallsPerTurn?: number;
      maxIdenticalToolCalls?: number;
      allowDangerousToolCalls?: boolean;
      /** `Goal.origin`, so the wiring can derive the attempt's room audience
       *  (plan personality-memory-boundary step 5; goals have no stamp column). */
      origin?: GoalOrigin;
      /** ADR 0015 (G-MSN-EXEC): the attempt's exec was shown to run in the mission's box. Set only
       *  by `MissionActBinding.attempt` (wiring), the one setter; `createGoalAttempt` forwards it
       *  only for a mission origin. The goal runner itself never sets it. */
      containedExec?: true;
    },
  ) => AsyncGenerator<AgentEvent>;
  /** True for a goal whose attempt runs no turn by design (a mission version's verify goal: wiring's
   *  `MissionActBinding.verifyOnly`): its tool-less attempt is judged by the verifier as is, never
   *  nudged or failed as `no_work` (./no-work.ts). Absent: false for every goal. */
  verifyOnly?: (goal: Goal) => boolean;
  /** Read-only planning turn. When wired, every goal runs a planning phase
   *  BEFORE its first attempt: the plan is produced, persisted, and injected
   *  into execution — no plan, no execution. When ABSENT (store-only and most
   *  test construction) planning is SKIPPED and behavior is unchanged, so the
   *  existing goal-runner suite needs no rewrite. Production wiring always
   *  provides this (with a read-only toolset override), so production goals
   *  always plan. Same shape as `runAttempt` minus the execution-only knobs. */
  runPlan?: (
    sessionKey: string,
    firstMessage: string,
    opts: {
      abortSignal: AbortSignal;
      personalityId?: string;
      userId?: string;
      /** `Goal.origin` — see `runAttempt`. */
      origin?: GoalOrigin;
      /** ADR 0015 (G-MSN-EXEC): as on `runAttempt`; set only by `MissionActBinding.wrapPlan` (wiring),
       *  so a mission goal's planning turn can look at the repo in the box. The runner never sets it. */
      containedExec?: true;
    },
  ) => AsyncGenerator<AgentEvent>;
  /** Judge for acceptance checks that carry no `command`. Production wiring
   *  binds `createLLMCheckJudge` to the deployment's LLM. When ABSENT (tests,
   *  standalone) such a check falls back to a verbatim substring match of its
   *  description — which almost never passes — marked `method: 'substring'`. */
  judgeCheck?: CheckJudge;
  /** Injectable sleep for transient-error retry backoff. Defaults to a real
   *  setTimeout delay; tests inject a recorder to skip waiting. */
  sleepFn?: (ms: number) => Promise<void>;
  /**
   * Runs an acceptance check's `command` for the goal's personality (S1, plan
   * openclaw-2026.9.6-gaps). Production passes `createAcceptanceCheckExecutor`
   * (packages/wiring/src/acceptance-check-executor.ts). Absent → the judge
   * refuses every command check (`NO_EXECUTOR_EVIDENCE` in ./judge).
   */
  execAcceptanceCheck?: AcceptanceCheckExecutor;
  /** The goal's cloud workspace (plan 08 Task 0.12, ./workspace-port); absent → no calls. */
  workspace?: GoalWorkspacePort;
  /**
   * Called once at each terminal transition (completed, exhausted, failed, cancelled), after the
   * status write applied, with the goal as stored. A throw is logged and swallowed (`./ended`).
   */
  onGoalEnded?: OnGoalEnded;
  logger?: Logger;
}

/** Runs one acceptance-check command on behalf of a goal's personality. */
export type AcceptanceCheckExecutor = (
  command: string,
  ctx: { personalityId: string; goalId?: string },
) => Promise<CommandResult>;
