import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { withUsageScope } from '@ethosagent/core';
import type {
  ApprovalTier,
  Goal,
  GoalCheckLock,
  GoalStatus,
  GoalStore,
  HookRegistry,
  SteerSink,
  VerificationLevel,
} from '@ethosagent/types';
import { answerSuffix, GOAL_LIVE_STATUSES } from '@ethosagent/types';
import { type AskResult, type AskState, askGoal, findAnswer, goalAskState } from './ask';
import { budgetStopEvent, stopForBudget } from './budget-stop';
import {
  type AcceptanceCheckExecutor,
  type CancelDecision,
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_STALE_MS,
  type GoalRunnerConfig,
  type GoalRunnerVerifierMode,
  type LeasedGoalStore,
} from './config';
import {
  CONTINUE_AFTER_UPGRADE,
  type DraftChecksStart,
  nextAttemptN,
  preflightDraft,
  settleDrafting,
} from './draft-checks';
import { judgeScope, priorSpendUsd, stampSpend } from './goal-cost';
import { GoalHookEmitter } from './goal-hooks';
import { heldText, RunController, refusedByOwner } from './hold';
import { type CheckJudge, isConverged, judge, unlockedLevel } from './judge';
import { NO_WORK_NUDGE, noWorkVerifier, owesWork } from './no-work';
import { runPlanningPhase, spent } from './plan-run';
import { GOAL_AUTONOMY_DIRECTIVE, renderGoalPrompt } from './prompts';
import {
  classifyFailure,
  exhaustedInfo,
  isPlateau,
  judgedSpec,
  type RetryStrategy,
  rejectionGaps,
  retryContextFor,
} from './retry-context';
import {
  decisionRecorded,
  finishReview,
  pendingRetry,
  type ReviewDecisionInput,
  reviewTransitions,
} from './review-decision';
import {
  ArraySteerSink,
  abortedPromise,
  isTransientError,
  recoveryExhaustedText,
  recoveryJourneyText,
  recoveryReflection,
  type StopCause,
  splitResult,
  TRANSIENT_RETRY_DELAYS_MS,
  trackToolEnd,
  verifyDonePayload,
} from './run-support';
import { type GoalVerifierPort, type GoalVerifyResult, verifiedStamp } from './verifier-port';
import { GoalWorkspaceHooks } from './workspace-port';

export * from './ask';
export { COST_CAP_PREFIX } from './budget-stop';
export type {
  AcceptanceCheckExecutor,
  GoalRunnerConfig,
  GoalRunnerVerifierMode,
  LeasedGoalStore,
} from './config';
export type {
  DraftChecksOutcome,
  DraftChecksResult,
  DraftChecksStart,
} from './draft-checks';
export { HELD_PREFIX } from './hold';
export {
  type CheckJudge,
  type CheckJudgeInput,
  type CheckJudgeResult,
  type CommandResult,
  isConverged,
  judge,
  NO_EXECUTOR_EVIDENCE,
} from './judge';
export { createLLMCheckJudge, type LLMCheckJudgeOptions } from './llm-check-judge';
export * from './notifications';
export { buildRetryContext, classifyFailure, type RetryStrategy } from './retry-context';
export type { ReviewDecisionInput, ReviewDecisionKind, ReviewTransitions } from './review-decision';
export * from './verifier-port';
export * from './workspace-port';

/** Why `required` mode parks a goal that has no locked checks. */
const REQUIRED_NO_LOCK =
  'goals.verifier.mode is required and this goal has no locked checks, so it cannot complete on its own';

export class GoalRunner {
  private store: LeasedGoalStore;
  private runSeq = 0;
  private readonly ownerId: string;
  private readonly heartbeatMs: number;
  private readonly staleMs: number;
  /** Refreshes the lease of every goal in `activeRuns`. Started by the first
   *  claim, unref'd, cleared when nothing is active and by `shutdown()`. */
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private maxTurnsSafetyValve: number;
  /** goalId → the goal's CURRENT run on this runner. */
  private activeRuns = new Map<string, RunController>();
  private activeRunState = new Map<string, { getPartial: () => string; queuedSteers: string[] }>();
  private activeSteerSinks = new Map<string, SteerSink>();
  /** Every fire-and-forget run (plan-then-run, resume) still unwinding — what
   *  `shutdown()` awaits. Each entry removes itself once it settles. */
  private readonly runs = new Set<Promise<void>>();
  /** The controller of every run in `runs` — including a superseded run no
   *  longer in `activeRuns` — so `shutdown()` can abort all it awaits. */
  private readonly liveRuns = new Set<RunController>();
  /** Set by `shutdown()`: no new start or resume, and an aborted run ends
   *  `interrupted` instead of being judged or failed. */
  private shuttingDown = false;
  private hooks: HookRegistry | undefined;
  private readonly notify: GoalHookEmitter;
  private runAttempt: GoalRunnerConfig['runAttempt'];
  private runPlan: GoalRunnerConfig['runPlan'];
  private judgeCheck: CheckJudge | undefined;
  private sleep: (ms: number) => Promise<void>;
  private execAcceptanceCheck: AcceptanceCheckExecutor | undefined;
  private readonly ws: GoalWorkspaceHooks;
  private readonly verifierMode: GoalRunnerVerifierMode;
  private readonly verifier: GoalVerifierPort | undefined;
  private readonly verifyOnly: GoalRunnerConfig['verifyOnly'];

  constructor(config: GoalRunnerConfig) {
    this.store = config.store;
    this.ownerId = config.ownerId ?? randomUUID();
    this.heartbeatMs = config.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.staleMs = config.staleMs ?? DEFAULT_STALE_MS;
    this.maxTurnsSafetyValve = config.maxTurnsSafetyValve ?? 100;
    this.hooks = config.hooks;
    this.notify = new GoalHookEmitter(config.hooks);
    this.runAttempt = config.runAttempt;
    this.runPlan = config.runPlan;
    this.verifierMode = config.verifierMode ?? 'off';
    this.verifier = config.verifier;
    this.verifyOnly = config.verifyOnly;
    this.judgeCheck = config.judgeCheck;
    this.sleep = config.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.execAcceptanceCheck = config.execAcceptanceCheck;
    this.ws = new GoalWorkspaceHooks(config, this.store);
  }

  /**
   * Whether `startGoal`/`resume` will actually execute attempts. False for
   * store-only construction (no `runAttempt`), where `startGoal` records
   * `run_start` and returns. A host that creates goals on a user's behalf
   * checks this BEFORE writing the row — apps/web-api `GoalsService.create`
   * refuses otherwise — so it never leaves a `running` goal nothing runs.
   * False again once `shutdown()` has been called: a stopping runner starts
   * nothing (pinned in __tests__/lease.test.ts).
   */
  canExecute(): boolean {
    return this.runAttempt !== undefined && !this.shuttingDown;
  }

  private newRun(): RunController {
    this.runSeq += 1;
    return new RunController(`${this.ownerId}:${this.runSeq}`);
  }

  /** Take the goal's lease for `run` and make sure the heartbeat is running. */
  private claim(goalId: string, run: RunController): void {
    this.store.claimGoal(goalId, run.lease);
    this.ensureHeartbeat();
    this.ws.prefetch(goalId, run.lease);
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer || this.shuttingDown) return;
    this.heartbeatTimer = setInterval(() => this.beat(), this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private beat(): void {
    if (this.activeRuns.size === 0) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
      return;
    }
    for (const [goalId, controller] of [...this.activeRuns]) {
      try {
        // Cancelled by anyone, or resumed by another run: stop spending on it.
        // The run then unwinds through `endIfStopped` without a write.
        if (!this.store.heartbeatGoal(goalId, controller.lease)) controller.abort();
      } catch {
        // A missed beat only ages the lease; if beats keep failing, a peer's
        // recovery interrupts the goal after staleMs — the documented outcome
        // for a runner that cannot write. Throwing here would crash the process.
      }
    }
  }

  /** Status write for `run` (`LeasedGoalStore.updateRunStatus`): refused once
   *  the goal is cancelled or held by another run. Returns whether it applied;
   *  completion/failure hooks fire only when it did. Without a run (a direct
   *  `judgeAttempt` call) it writes as the goal's current run on this runner. */
  private setStatus(
    run: RunController | undefined,
    goalId: string,
    status: GoalStatus,
    extra?: Parameters<GoalStore['updateStatus']>[2],
  ): boolean {
    const lease = run?.lease ?? this.activeRuns.get(goalId)?.lease ?? this.ownerId;
    const stamped = stampSpend({ store: this.store, ws: this.ws }, goalId, status, extra);
    const ok = this.store.updateRunStatus(goalId, lease, status, stamped);
    if (ok) this.ws.statusWritten(goalId, status, extra?.errorText, this.shuttingDown);
    return ok;
  }

  /** Forget `run`'s bookkeeping — only while it is still the goal's current
   *  run: a resume on this runner may already have registered a newer one. */
  private release(goalId: string, run: RunController): void {
    if (this.activeRuns.get(goalId) !== run) return;
    this.activeRuns.delete(goalId);
    this.activeRunState.delete(goalId);
  }

  /**
   * Phase/attempt boundary check — the same observation a heartbeat makes. When
   * the goal was cancelled (here or in another process) or another run took
   * its lease — including a resume on this same runner — abort the run and end
   * it quietly: no status write, no hooks, and the newer run's bookkeeping
   * left alone. Pinned by __tests__/cancel-lease.test.ts.
   */
  private endIfStopped(goalId: string, controller: RunController): boolean {
    let live: boolean;
    try {
      live = this.store.heartbeatGoal(goalId, controller.lease);
    } catch {
      // A beat the store refused (a peer's write lock) is not a stop signal:
      // ending the run here would kill a paid, uncancelled run silently, with
      // the goal left `running` and nothing to unwind it. Keep going — like
      // `beat()`, a missed beat only ages the lease, and if the store stays
      // unwritable the stale sweep interrupts the goal after `staleMs`. Pinned
      // by __tests__/lease.test.ts ("a heartbeat the store refuses").
      return false;
    }
    if (live) return false;
    controller.abort();
    if (this.activeRuns.get(goalId) === controller) this.activeSteerSinks.delete(goalId);
    this.release(goalId, controller);
    return true;
  }

  /**
   * Start a goal run. If a loop-bearing runAttempt was wired, emits run_start
   * and launches the plan-then-run pipeline fire-and-forget, returning
   * immediately. Without runAttempt this is store-only (records run_start and
   * returns), which keeps store-only construction type-checking.
   */
  async startGoal(goalId: string): Promise<void> {
    // A runner that is shutting down starts nothing; a row left `running` here
    // is marked `interrupted` by the next boot's `recoverOrphans`.
    if (this.shuttingDown) return;
    const goal = this.store.get(goalId);
    if (!goal) throw new Error(`Goal not found: ${goalId}`);
    if (goal.status !== 'running') return;
    // Double-start guard: a run loop is already active for this goal — a second
    // loop would clobber the registered AbortController and race the first.
    if (this.activeRuns.has(goalId)) return;

    const controller = this.newRun();
    this.activeRuns.set(goalId, controller);

    // run_start is emitted ONCE here, at the top of the run (before any planning
    // or attempt), so the execution graph shows GOAL first. The store-only path
    // below preserves the same single emission; runAttemptLoop no longer emits
    // it for n===1, keeping resume (which re-enters runAttemptLoop directly) from
    // double-emitting on an already-started goal.
    this.store.appendEvent(goalId, 'run_start', {
      attemptN: 1,
      sessionKey: `goal:${goalId}:attempt-1`,
    });

    if (!this.runAttempt) {
      // Store-only construction: run_start recorded above, nothing to run —
      // and no lease, so recovery treats the row as unowned.
      return;
    }
    this.claim(goalId, controller);

    // Fire-and-forget: plan (when a planning callback is wired), then launch the
    // convergence/retry loop. Kept off startGoal's awaited path so goal creation
    // returns fast — planning runs in the background.
    this.track(
      this.detached(() => this.planThenRun(goal, controller)),
      controller,
    );
  }

  /**
   * Stop this runner for good (F06 — the owning loop's `dispose()` calls it
   * BEFORE goals.db closes): refuse every further start and resume, abort
   * each in-flight run through its AbortController, and wait for every run to
   * unwind. An aborted run ends `interrupted` — the status `recoverOrphans`
   * gives a run the process lost, and one `resume` accepts — so the next boot
   * sees it the same way whether the stop was graceful or not. A goal that was
   * cancelled first keeps `cancelled`. Nothing writes to the store after this
   * resolves. Pinned by `__tests__/shutdown.test.ts`.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    // No beats after this: the runs below end `interrupted` themselves.
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    // Every run it is about to await — a superseded one no longer in
    // `activeRuns` too, or the await below would never resolve.
    for (const controller of this.liveRuns) controller.abort();
    await Promise.all([...this.runs]);
    await this.ws.settle();
  }

  /**
   * F06 — resolves once no goal run of this runner is still in flight (at once
   * when none is). Unlike `shutdown()` it aborts nothing: a host retiring a
   * loop it has REPLACED (the chat `/model` switch) waits on this so a goal
   * running there finishes on the loop it started on, then disposes the loop.
   * Pinned by `__tests__/when-idle.test.ts`.
   */
  async whenIdle(): Promise<void> {
    while (this.runs.size > 0) {
      await Promise.all([...this.runs]);
    }
  }

  /**
   * Follow a fire-and-forget run: `shutdown()` awaits it, and its rejection is
   * swallowed here because nobody is listening. A store write that throws from
   * inside a run therefore ends it quietly — the goal keeps whatever status it
   * had, its lease stops being beaten, and the stale sweep (`recoverOrphans`)
   * is the backstop that marks it `interrupted`. The boundary check does NOT
   * take that path: see `endIfStopped`.
   */
  /**
   * V3-1 — runs `fn` in the async context this runner was constructed in
   * (composition time), not the caller's. `startGoal` is called from inside the
   * `goal_create` tool call and its run is fire-and-forget; launched in that
   * call's context, every attempt inherited the batch's run-taint link
   * (packages/core/src/scoped/run-taint.ts) while the batch stayed open.
   * Pinned by `__tests__/taint-isolation.test.ts`.
   */
  private readonly detached = AsyncResource.bind(<T>(fn: () => T): T => fn());

  private track(run: Promise<void>, controller: RunController): void {
    this.liveRuns.add(controller);
    const settled: Promise<void> = run
      .catch(() => {})
      .finally(() => {
        this.runs.delete(settled);
        this.liveRuns.delete(controller);
      });
    this.runs.add(settled);
  }

  /** True when `controller`'s run was aborted by `shutdown()` or held by its owner (`hold`). */
  private stoppedByShutdown(controller: RunController): boolean {
    return controller.signal.aborted && (this.shuttingDown || controller.held !== undefined);
  }

  /** Park this runner's live run of `goalId` as `interrupted` for its owner; `resume` continues it (./hold). */
  hold(goalId: string, reason: string): boolean {
    return this.activeRuns.get(goalId)?.hold(reason) ?? false;
  }

  /** End a run `shutdown()` aborted as `interrupted` — unless it already left
   *  the active states (a `cancel()` that raced the shutdown keeps its status). */
  private interruptForShutdown(
    goalId: string,
    controller: RunController,
    outputPartial: string,
  ): void {
    const status = this.store.get(goalId)?.status;
    if (
      status === 'planning' ||
      status === 'running' ||
      status === 'judging' ||
      status === 'retrying'
    ) {
      this.setStatus(controller, goalId, 'interrupted', {
        errorText: controller.held
          ? heldText(controller.held)
          : 'Interrupted: the runtime shut down',
        ...(outputPartial ? { outputPartial } : {}),
      });
    }
    this.release(goalId, controller);
  }

  /**
   * Ordering seam: PLAN (when wired) then ATTEMPT 1. When no planning callback
   * is wired, planning is skipped and the attempt loop runs directly — this is
   * why the existing goal-runner suite (which constructs without runPlan) is
   * unchanged. When planning fails, runPlanningPhase has already finalized the
   * goal (failed/interrupted) and returns false, so no attempt runs.
   */
  private async planThenRun(goal: Goal, controller: RunController): Promise<void> {
    if (this.runPlan) {
      const planned = await this.runPlanningPhase(goal, controller);
      if (!planned) return;
      // Reload so the plan just persisted flows into the attempt prompt.
      const withPlan = this.store.get(goal.id) ?? goal;
      if (this.verifier) {
        const next = await this.afterPlan(withPlan, controller, this.verifier);
        if (next === 'stop') return;
        await this.runAttemptLoop(next, controller, 1, renderGoalPrompt(next, this.verifier));
        return;
      }
      await this.runAttemptLoop(withPlan, controller, 1, renderGoalPrompt(withPlan, this.verifier));
      return;
    }
    if (this.verifier && !(await this.recaptureBaseline(goal, controller, this.verifier))) return;
    await this.runAttemptLoop(goal, controller, 1, renderGoalPrompt(goal, this.verifier));
  }

  /**
   * A locked goal entering attempt 1 may be missing its baseline (the capture failed, the goal was
   * resumed): capture it before the attempt. Only `planThenRun` calls this, and a goal with attempts
   * resumes through `runAttemptLoop` instead, so the workspace has not been worked on yet. The port's
   * `captureBaseline` is once-only, so this is a no-op when one exists.
   * Pinned by runner-verify.test.ts "re-captures it before attempt 1".
   */
  private async recaptureBaseline(
    goal: Goal,
    controller: RunController,
    verifier: GoalVerifierPort,
  ): Promise<boolean> {
    if (!this.store.getLock?.(goal.id)) return true;
    return this.captureBaseline(goal, controller, verifier);
  }

  /**
   * Verifier-first goals: after a successful plan, act on the port's decision. Returns the goal to run
   * attempt 1 for, or 'stop' when the goal was parked (or the run ended). A skip is recorded as
   * `checks_drafted { skipped }`; a skip with no reason records nothing, so a goal with the verifier
   * off keeps today's exact event sequence. An `auto_approve` locks and baselines without ever
   * entering `awaiting_approval`; if the lock is refused or throws, the goal parks for a person.
   */
  private async afterPlan(
    goal: Goal,
    controller: RunController,
    verifier: GoalVerifierPort,
  ): Promise<Goal | 'stop'> {
    const decision = verifier.needsApproval(goal);
    if (decision.outcome === 'skip') {
      if (!(await this.recaptureBaseline(goal, controller, verifier))) return 'stop';
      if (decision.reason) {
        this.store.appendEvent(goal.id, 'checks_drafted', { skipped: decision.reason });
      }
      return goal;
    }
    if (decision.outcome === 'auto_approve') {
      let locked = false;
      try {
        locked = await verifier.autoLock(goal);
      } catch (err) {
        this.store.appendEvent(goal.id, 'error', {
          error: err instanceof Error ? err.message : String(err),
          code: 'auto_approve_failed',
        });
      }
      if (locked) {
        if (!(await this.captureBaseline(goal, controller, verifier))) return 'stop';
        return this.store.get(goal.id) ?? goal;
      }
      this.parkGoal(goal, controller, {});
      return 'stop';
    }
    this.parkGoal(goal, controller, decision);
    return 'stop';
  }

  /** Park the goal on a person: one store write for status + lease, then the hook, once. */
  private parkGoal(
    goal: Goal,
    controller: RunController,
    info: { tier?: ApprovalTier; reason?: string },
  ): void {
    // The park event goes in the same transaction as the status (`SQLiteGoalStore.parkGoal`), so
    // `decisionRecorded` never sees a parked goal whose latest park event is an earlier park's.
    const parkEvent = { awaiting: true, ...(info.tier ? { tier: info.tier } : {}) };
    if (this.store.parkGoal(goal.id, controller.lease, parkEvent)) {
      this.ws.statusWritten(goal.id, 'awaiting_approval', undefined, this.shuttingDown);
      this.notify.fireGoalAwaitingHuman(goal, {
        kind: 'approve_checks',
        reason: info.reason ?? 'Drafted checks need approval before the goal runs',
        ...(info.tier ? { tier: info.tier } : {}),
      });
    }
    this.release(goal.id, controller);
  }

  /**
   * Resume a goal parked in `awaiting_approval` after its checks were approved (or rejected with
   * "run unverified"). One conditional UPDATE claims it (`LeasedGoalStore.resumeAwaitingApproval`),
   * so a second approval, or a goal in any other status, returns false and starts nothing. The
   * baseline is captured once, after the claim and before attempt 1.
   */
  async resumeAfterApproval(goalId: string): Promise<boolean> {
    if (this.shuttingDown || !this.runAttempt) return false;
    const controller = this.newRun();
    if (!this.store.resumeAwaitingApproval(goalId, controller.lease)) return false;
    const goal = this.store.get(goalId);
    if (!goal) return false;

    this.activeRuns.set(goalId, controller);
    this.ensureHeartbeat();
    this.ws.prefetch(goalId, controller.lease);
    this.track(
      this.detached(() => this.baselineThenRun(goal, controller)),
      controller,
    );
    return true;
  }

  /**
   * An operator's opt-in upgrade (D13): plan an interrupted / needs_clarification goal with drafting, then park it
   * (never `autoLock`, never an attempt). Answers on the claim; `outcome` settles with the turn (`settleDrafting`).
   */
  async draftChecks(goalId: string): Promise<DraftChecksStart> {
    const pre = preflightDraft(
      { store: this.store, verifier: this.verifier, canRun: this.canExecute() && !!this.runPlan },
      goalId,
    );
    if (!pre.ok) return pre;
    const controller = this.newRun();
    if (!this.store.resumeForDrafting?.(goalId, controller.lease, pre.fromParked)) {
      return { ok: false, reason: 'wrong_status' };
    }
    this.activeRuns.set(goalId, controller);
    this.ensureHeartbeat();
    this.ws.prefetch(goalId, controller.lease);
    const outcome = this.detached(() =>
      settleDrafting({
        store: this.store,
        verifier: pre.verifier,
        goal: pre.goal,
        lease: controller.lease,
        attemptCount: pre.attemptCount,
        revBefore: pre.verifier.latestDraftRev(goalId),
        plan: () => this.runPlanningPhase(pre.goal, controller),
        statusWritten: (st) => this.ws.statusWritten(goalId, st, undefined, this.shuttingDown),
        park: (fresh, info) => this.parkGoal(fresh, controller, info),
        release: () => this.release(goalId, controller),
      }),
    );
    const settled = outcome.then(() => undefined);
    this.track(settled, controller);
    return { ok: true, outcome };
  }

  /**
   * The host sweep (P28): resume every parked goal whose approval is already recorded, for the goals
   * `owns` accepts. A decision is recorded, never executed, by the approval surfaces (CLI, web, slash,
   * channel): `GoalReviewService` writes the lock (approve) or, for run unverified, a `reject_checks`
   * review row plus its `review_decided { runUnverified: true }` event (one transaction) and leaves the goal `awaiting_approval`. A long-lived host calls this at start-up and on a timer, so
   * the process that holds the run is the one that owns the goal. `resumeAfterApproval`'s conditional
   * UPDATE keeps two sweeps from starting it twice. Returns the ids it resumed.
   */
  async resumeApproved(owns: (goal: Goal) => boolean = () => true): Promise<string[]> {
    const resumed: string[] = [];
    for (const goal of this.store.list({ status: 'awaiting_approval' })) {
      if (!owns(goal) || !decisionRecorded(this.store, goal.id)) continue;
      if (await this.resumeAfterApproval(goal.id)) resumed.push(goal.id);
    }
    // A retry a person recorded on a `needs_review` goal is started here too (same single start, same owner filter).
    for (const goal of this.store.list({ status: 'needs_review' })) {
      // `owns` first: `pendingRetry` reads every event of the goal, and k loops each run this sweep.
      const retry = owns(goal) ? pendingRetry(this.store, goal) : null;
      if (retry && (await this.retryReviewed(goal, retry.note))) resumed.push(goal.id);
    }
    return resumed;
  }

  /**
   * A person's accept / reject / exhaust of a `needs_review` goal: one conditional write (`ReviewGoalStore`),
   * then this runner's workspace hook and goal_* notification. The new status, or null when the goal was not in
   * review, or 'unsupported' for a store that cannot decide. Pinned by __tests__/review-decision.test.ts.
   */
  finishReview(goalId: string, d: ReviewDecisionInput): ReturnType<typeof finishReview> {
    return finishReview(
      {
        store: this.store,
        left: (goal, to, info) => {
          this.ws.statusWritten(goal.id, to, info.errorText, this.shuttingDown);
          if (to === 'completed') this.notify.fireGoalCompleted(goal, info.output);
          else if (to === 'failed')
            this.notify.fireGoalFailed(goal, info.errorText ?? '', info.output);
          else this.notify.fireGoalExhausted(goal, info.output, info.verdict);
        },
      },
      goalId,
      d,
    );
  }

  /** Start attempt n+1 of a goal a person sent back: the note leads its first message. False when not started. */
  private async retryReviewed(goal: Goal, note: string): Promise<boolean> {
    const transitions = reviewTransitions(this.store);
    if (this.shuttingDown || !this.runAttempt || !transitions) return false;
    const n = this.store.getAttempts(goal.id).at(-1)?.n ?? 0;
    // No attempt left to retry into: the decision ends the goal instead.
    if (n >= goal.maxAttempts)
      return this.finishReview(goal.id, { kind: 'exhaust', note }) !== null;
    const controller = this.newRun();
    if (!transitions.resumeFromReview(goal.id, controller.lease)) return false;
    const fresh = this.store.get(goal.id);
    if (!fresh) return false;
    this.activeRuns.set(goal.id, controller);
    // Limitation (no enforcer): the note is in memory until attempt n+1 stores it; a crash loses it (review row keeps it).
    this.activeRunState.set(goal.id, {
      getPartial: () => '',
      queuedSteers: note.trim() ? [`[REVIEWER NOTE] ${note.trim()}`] : [],
    });
    this.ensureHeartbeat();
    this.ws.prefetch(goal.id, controller.lease);
    const ctx = this.getRetryContext(goal.id) ?? renderGoalPrompt(fresh, this.verifier);
    this.track(
      this.detached(() => this.runAttemptLoop(fresh, controller, n + 1, ctx)),
      controller,
    );
    return true;
  }

  /**
   * The only way a parked goal is rejected. `runUnverified` resumes it with no lock; otherwise it is
   * cancelled. Both are conditional on the goal still being `awaiting_approval`, so false means
   * nothing changed (it was approved, cancelled or already resumed by someone else).
   */
  async rejectAwaitingApproval(
    goalId: string,
    opts: { runUnverified: boolean; decision?: CancelDecision },
  ): Promise<boolean> {
    if (opts.runUnverified) return this.resumeAfterApproval(goalId);
    // A deny's audit commits with the cancel (`cancelWithDecision`); a store that cannot do that is refused, not half-recorded.
    if (opts.decision && !this.store.cancelWithDecision) {
      throw new Error('this goal store cannot record a deny atomically with its cancel');
    }
    const cancelled = opts.decision
      ? this.store.cancelWithDecision?.(goalId, opts.decision)
      : this.store.cancelAwaitingApproval(goalId);
    if (!cancelled) return false;
    this.ws.parked(goalId, 'cancelled');
    return true;
  }

  /** Capture the baseline once; false when it failed and the goal was finalized (or stopped). */
  private async captureBaseline(
    goal: Goal,
    controller: RunController,
    verifier: GoalVerifierPort | undefined,
  ): Promise<boolean> {
    if (!verifier) return true;
    try {
      await verifier.captureBaseline(goal);
      return true;
    } catch (err) {
      if (this.endIfStopped(goal.id, controller)) return false;
      const msg = err instanceof Error ? err.message : String(err);
      this.store.appendEvent(goal.id, 'error', { error: msg, code: 'baseline_failed' });
      const errorText = `Baseline capture failed: ${msg}`;
      if (this.setStatus(controller, goal.id, 'failed', { errorText })) {
        this.notify.fireGoalFailed(goal, errorText, '');
      }
      this.release(goal.id, controller);
      return false;
    }
  }

  private async baselineThenRun(goal: Goal, controller: RunController): Promise<void> {
    if (!(await this.captureBaseline(goal, controller, this.verifier))) return;
    if (this.stoppedByShutdown(controller)) {
      this.interruptForShutdown(goal.id, controller, '');
      return;
    }
    const fresh = this.store.get(goal.id) ?? goal;
    // After an upgrade (`draftChecks`) attempts already ran: continue at the interrupted one, else the next (draft-checks.ts).
    const earlier = this.store.getAttempts(goal.id);
    const n = nextAttemptN(earlier);
    const prompt = renderGoalPrompt(fresh, this.verifier);
    await this.runAttemptLoop(
      fresh,
      controller,
      n,
      earlier.length > 0 ? `${prompt}\n\n${CONTINUE_AFTER_UPGRADE}` : prompt,
    );
  }

  /**
   * Run the mandatory planning phase: a read-only turn that investigates and
   * produces the plan. On success the plan is persisted, status returns to
   * 'running', and plan_ready is appended; returns true so the attempt loop
   * proceeds. On an error event, empty plan, or abort, the goal is finalized
   * (failed / interrupted / cancelled) and false is returned — guaranteeing
   * "no plan, no execution". Returns true immediately when no planning callback
   * is wired (planning skipped).
   */
  private runPlanningPhase(goal: Goal, controller: RunController): Promise<boolean> {
    return runPlanningPhase(
      {
        store: this.store,
        ws: this.ws,
        runPlan: this.runPlan,
        sleep: this.sleep,
        hooks: this.hooks,
        verifier: this.verifier,
        verifierMode: this.verifierMode,
        notify: this.notify,
        setStatus: (c, id, st, x) => this.setStatus(c, id, st, x),
        release: (id, c) => this.release(id, c),
        endIfStopped: (id, c) => this.endIfStopped(id, c),
        stoppedByShutdown: (c) => this.stoppedByShutdown(c),
        interruptForShutdown: (id, c, p) => this.interruptForShutdown(id, c, p),
      },
      goal,
      controller,
    );
  }

  /**
   * Run attempt n to completion, then judge it. On a non-converged 'retrying'
   * verdict, recurse for attempt n+1 with the retry context. The AbortController
   * stays registered in activeRuns for the whole multi-attempt loop; the
   * per-attempt prompt injector is registered and cleaned up per attempt.
   */
  private async runAttemptLoop(
    goal: Goal,
    controller: RunController,
    n: number,
    firstMessage: string,
    strategy?: RetryStrategy,
  ): Promise<void> {
    const runAttempt = this.runAttempt;
    if (!runAttempt) return;
    // A retry reached after `shutdown()` aborted the run opens no new attempt.
    if (this.stoppedByShutdown(controller)) {
      this.interruptForShutdown(goal.id, controller, '');
      return;
    }
    // Boundary: a goal cancelled (or taken over) since the last phase opens no attempt.
    if (this.endIfStopped(goal.id, controller)) return;

    const sessionKey = `goal:${goal.id}:attempt-${n}`;

    // Create the attempt row ONCE per n. On resume the row for n already exists;
    // re-inserting would duplicate it, so guard on the existing row.
    const existing = this.store.getAttempts(goal.id).find((a) => a.n === n);
    if (!existing) {
      this.store.saveAttempt({
        goalId: goal.id,
        n,
        sessionKey,
        outputMd: null,
        artifacts: null,
        verdict: null,
        strategyUsed: 'first',
        costUsd: null,
        traceId: null,
        startedAt: Date.now(),
        completedAt: null,
      });
    }

    // run_start is emitted once by startGoal; every attempt opens with attempt_start (execution.test.ts). A resume
    // re-enters an opened attempt and records no second one (resume-attempt-start.test.ts). The guard keys on the
    // EVENT, not the row, so a crash between the two writes still gets its attempt_start. A question asked before
    // the crash stays pending across the resume until the attempt ends (ask.test.ts "a resume records no boundary").
    const opened = this.store
      .getEvents(goal.id)
      .some((e) => e.eventType === 'attempt_start' && e.payload.attemptN === n);
    if (!opened) {
      this.store.appendEvent(goal.id, 'attempt_start', {
        attemptN: n,
        sessionKey,
        strategy: strategy ?? 'first',
      });
    }

    // Inject the goal spec into the system prompt for THIS attempt's session only.
    let cleanupInjector: (() => void) | undefined;
    if (this.hooks) {
      cleanupInjector = this.hooks.registerModifying('before_prompt_build', async (payload) => {
        if (payload.sessionId !== sessionKey) return null;
        return {
          prependSystem: `${renderGoalPrompt(goal, this.verifier)}\n\n${GOAL_AUTONOMY_DIRECTIVE}`,
        };
      });
    }

    let output = '';
    let turns = 0;
    let tools = 0;
    let costUsd = 0;
    const priorUsd = priorSpendUsd(this.store, goal.id, n); // cap: plan + earlier attempts
    let inputTokens = 0;
    let outputTokens = 0;
    let pendingText = '';
    let accumulated = '';
    let budgetCapped = false;
    let completionSummary: string | undefined;
    let recoveryCount = 0;
    let transientRetries = 0;
    let transientRetryError: string | null = null;
    let lastToolError = '';
    let nudged = false;

    // Track consecutive tool failures per tool (a success breaks the streak).
    // This runner-level streak catches failure loops the loop-level guards
    // miss; loop-level budget/watcher stops arrive as structured `halt` events.
    // Either way the run must not be judged as clean output.
    const consecutiveFailures = new Map<string, number>();
    let stopCause: StopCause | null = null;

    const flushText = (): void => {
      if (pendingText) {
        this.store.appendEvent(goal.id, 'turn_text', { text: pendingText });
        pendingText = '';
      }
    };

    // Create the per-attempt steer sink and register run-state. queuedSteers is a
    // SINGLE array reused across attempts for this goal so between-attempt steers
    // survive into the next attempt. getPartial reads the live accumulator.
    const steerSink = new ArraySteerSink();
    this.activeSteerSinks.set(goal.id, steerSink);
    const queuedSteers: string[] = this.activeRunState.get(goal.id)?.queuedSteers ?? [];
    this.activeRunState.set(goal.id, { getPartial: () => accumulated || output, queuedSteers });

    // Drain any steers queued between attempts into this attempt's first message.
    let effectiveFirstMessage = firstMessage;
    if (queuedSteers.length) {
      effectiveFirstMessage = `${queuedSteers.join('\n')}\n${firstMessage}`;
      queuedSteers.length = 0;
    }

    let currentMessage = effectiveFirstMessage;

    try {
      while (true) {
        // A non-transient `error` from this run. Like a transient one, it ends
        // the run but NOT the iterator: AgentLoop yields `error` before its
        // usage flush and trace close (and `done` before its turn-end work), and
        // leaving the `for await` early closes the generator and skips them
        // (F07). Everything after the error is drained, not read; the goal is
        // failed — or the attempt retried — once the iterator is exhausted,
        // which also keeps a retry on the SAME session key from starting while
        // the failed run is still finishing. Pinned by `__tests__/turn-tail.test.ts`.
        let fatalError: string | undefined;
        // What THIS attempt streamed. `accumulated` spans the whole run (it is
        // the run's partial across retries), and the answer rule compares
        // against one turn's own stream.
        let attemptStreamed = '';
        for await (const event of runAttempt(sessionKey, currentMessage, {
          abortSignal: controller.signal,
          steerSink,
          origin: goal.origin,
          ...(goal.personalityId ? { personalityId: goal.personalityId } : {}),
          ...(goal.userId ? { userId: goal.userId } : {}),
          ...(goal.maxToolCallsPerTurn != null
            ? { maxToolCallsPerTurn: goal.maxToolCallsPerTurn }
            : {}),
          ...(goal.maxIdenticalToolCalls != null
            ? { maxIdenticalToolCalls: goal.maxIdenticalToolCalls }
            : {}),
          ...(goal.allowDangerousToolCalls ? { allowDangerousToolCalls: true } : {}),
        })) {
          if ((transientRetryError || fatalError !== undefined) && event.type !== 'usage') continue;
          // Coalesce text deltas into turn-grained checkpoints — never per-delta.
          if (event.type !== 'text_delta') flushText();

          switch (event.type) {
            case 'text_delta':
              pendingText += event.text;
              accumulated += event.text;
              attemptStreamed += event.text;
              break;
            case 'thinking_delta':
              break;
            case 'tool_start':
              tools++;
              this.store.appendEvent(goal.id, 'tool_start', {
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                args: event.args,
              });
              if (event.toolName === 'goal_complete') {
                const a = event.args as { summary?: unknown };
                if (typeof a?.summary === 'string') completionSummary = a.summary;
              }
              break;
            case 'tool_end':
              this.store.appendEvent(goal.id, 'tool_end', {
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                ok: event.ok,
                durationMs: event.durationMs,
              });
              if (event.ok === false && event.error) lastToolError = event.error;
              if (refusedByOwner(event.error)) controller.hold(event.error ?? '');
              stopCause = trackToolEnd(consecutiveFailures, event, stopCause);
              break;
            case 'tool_progress':
              // Audience gate — only 'user' events surface; 'internal' is dropped.
              if (event.audience === 'user') {
                this.store.appendEvent(goal.id, 'turn_text', { text: event.message });
              }
              break;
            case 'halt':
              // Structured mid-run stop from the loop (tool budget or watcher
              // pause). The loop still emits a normal `done` afterwards, so
              // record the cause and let the recovery block below handle it.
              if (!stopCause) {
                stopCause = {
                  kind: event.kind,
                  tool: event.toolName ?? event.rule,
                  count: event.count ?? 0,
                  reason: event.message,
                };
              }
              break;
            case 'usage':
              costUsd += event.estimatedCostUsd;
              inputTokens += event.inputTokens;
              outputTokens += event.outputTokens;
              this.store.appendEvent(goal.id, 'usage', {
                inputTokens: event.inputTokens,
                outputTokens: event.outputTokens,
                estimatedCostUsd: event.estimatedCostUsd,
              });
              if (this.ws.overBudget(goal, priorUsd + costUsd)) {
                budgetCapped = true;
                stopForBudget(controller, this.ws, goal, priorUsd + costUsd);
              }
              break;
            case 'error': {
              const stopped = budgetStopEvent(controller.signal, event);
              this.store.appendEvent(goal.id, 'error', stopped);
              if (
                transientRetries < TRANSIENT_RETRY_DELAYS_MS.length &&
                isTransientError(event.error, event.code)
              ) {
                // Transient (rate limit / overload / timeout / network) — retry
                // the SAME attempt with backoff instead of failing the goal.
                transientRetryError = event.error;
                break;
              }
              fatalError = stopped.error;
              break;
            }
            case 'done':
              // The whole reply — a `returnDirect` answer arrives only as
              // `done.text`, after any preamble THIS attempt streamed;
              // `answerSuffix` is what is still owed.
              output = attemptStreamed + answerSuffix(attemptStreamed, event.text);
              turns = event.turnCount;
              break;
            default:
              // Forward-compat: ignore unknown event types.
              break;
          }
        }

        // Before the fatal-error branch: a shutdown abort surfaces as an
        // `aborted` error event, and it is an interruption, not a failure.
        if (this.stoppedByShutdown(controller)) {
          flushText();
          this.interruptForShutdown(goal.id, controller, accumulated || output);
          return;
        }
        // Likewise a cancel (here or in another process): its abort is not a failure.
        if (this.endIfStopped(goal.id, controller)) {
          flushText();
          return;
        }

        if (fatalError !== undefined) {
          const written = this.setStatus(controller, goal.id, 'failed', {
            errorText: fatalError,
            outputPartial: accumulated || output,
            ...spent(costUsd),
          });
          if (written) this.notify.fireGoalFailed(goal, fatalError, accumulated || output);
          cleanupInjector?.();
          this.release(goal.id, controller);
          return;
        }

        // After each run finishes: flush trailing text from this continuation.
        flushText();

        // Budget cap or cancel during this run → break out; the existing budget /
        // interrupt handling below the loop takes over.
        if (budgetCapped || controller.signal.aborted) {
          break;
        }

        // Transient LLM error → retry the SAME attempt in place with backoff.
        if (transientRetryError) {
          transientRetries++;
          const delayMs = TRANSIENT_RETRY_DELAYS_MS[transientRetries - 1] ?? 0;
          // Journey marker so the graph shows the retry (reuse turn_text).
          this.store.appendEvent(goal.id, 'turn_text', {
            text: `↻ Transient error — retrying (${transientRetries}/${TRANSIENT_RETRY_DELAYS_MS.length}) after ${delayMs / 1000}s: ${transientRetryError}`,
          });
          currentMessage =
            `The previous request failed transiently (${transientRetryError}). ` +
            `Continue the goal from where you left off.`;
          transientRetryError = null;
          // Cut short by an abort, so a shutdown does not wait out the backoff;
          // the re-run then sees the aborted signal and ends at once.
          await Promise.race([this.sleep(delayMs), abortedPromise(controller.signal)]);
          continue; // re-run the SAME session with the continuation message
        }

        // Mid-run stop (halt event or failure streak) → recover via reflection.
        // Budget halts ALWAYS recover — dangerous mode only disables the safety
        // watcher, not the loop's per-turn tool budgets. Watcher halts and
        // failure streaks skip recovery in dangerous mode (the watcher is
        // disabled there; keep the guard consistent for streaks).
        if (stopCause && (stopCause.kind === 'budget' || !goal.allowDangerousToolCalls)) {
          const max = goal.maxRecoveryAttempts ?? 2;
          if (recoveryCount < max) {
            recoveryCount++;
            // Journey marker so the graph shows the recovery (reuse turn_text).
            this.store.appendEvent(goal.id, 'turn_text', {
              text: recoveryJourneyText(stopCause, recoveryCount, max),
            });
            const reflection = recoveryReflection(stopCause, lastToolError);
            // Reset per-tool streak tracking + the stop cause so the next stretch
            // starts fresh; a recovery continuation that stops AGAIN re-sets it.
            // Each loop.run() continuation also resets the loop's per-turn budgets.
            consecutiveFailures.clear();
            stopCause = null;
            currentMessage = reflection;
            continue; // re-run the SAME session with the reflection message
          }
          // Recovery exhausted → terminal failure (owner decision: fail, don't ask).
          const errorText = recoveryExhaustedText(stopCause, recoveryCount);
          const failed = { errorText, outputPartial: accumulated || output, ...spent(costUsd) };
          if (this.setStatus(controller, goal.id, 'failed', failed)) {
            this.notify.fireGoalFailed(goal, errorText, failed.outputPartial);
          }
          cleanupInjector?.();
          this.release(goal.id, controller);
          return;
        }

        // Clean done, but nothing was done: one nudge on this session (./no-work).
        if (!nudged && owesWork(this.verifier, goal, tools, this.verifyOnly)) {
          nudged = true;
          currentMessage = NO_WORK_NUDGE;
          continue;
        }
        // Clean done (no unrecovered stop) → leave the recovery loop and proceed
        // to the normal judge/complete path.
        break;
      }

      if (budgetCapped) {
        this.store.appendEvent(goal.id, 'error', {
          error: 'Budget ceiling exceeded',
          code: 'budget_exceeded',
        });
        this.setStatus(controller, goal.id, 'interrupted', {
          outputPartial: accumulated || output,
          errorText: this.ws.budgetText(goal, priorUsd + costUsd),
        });
        cleanupInjector?.();
        this.release(goal.id, controller);
        return;
      }
    } catch (err) {
      // Generator threw (not an error event) — treat as failure (terminal).
      const msg = err instanceof Error ? err.message : String(err);
      flushText();
      if (this.endIfStopped(goal.id, controller)) return;
      this.store.appendEvent(goal.id, 'error', { error: msg, code: 'execution_failed' });
      const written = this.setStatus(controller, goal.id, 'failed', {
        errorText: msg,
        outputPartial: accumulated || output,
        ...spent(costUsd),
      });
      if (written) this.notify.fireGoalFailed(goal, msg, accumulated || output);
      cleanupInjector?.();
      this.release(goal.id, controller);
      return;
    } finally {
      cleanupInjector?.();
      // The steer sink lives only for this attempt; run-state (queuedSteers)
      // survives across retries and is cleared at terminal points below.
      // Only this attempt's sink: a superseded run must not drop the newer run's.
      if (this.activeSteerSinks.get(goal.id) === steerSink) this.activeSteerSinks.delete(goal.id);
    }

    if (turns >= this.maxTurnsSafetyValve) {
      controller.abort();
      this.setStatus(controller, goal.id, 'interrupted', {
        outputPartial: output || accumulated,
        errorText: `Turn limit reached (${this.maxTurnsSafetyValve} turns)`,
      });
      this.release(goal.id, controller);
      return;
    }

    // Persist this attempt's output/cost onto the attempt row.
    this.store.updateAttempt(goal.id, n, {
      costUsd,
      outputMd: output,
      completedAt: Date.now(),
    });

    // Persist run-level metrics onto the goal. judgeAttempt sets 'judging' again
    // (or completed/exhausted/retrying after); writing 'judging' here is consistent.
    this.setStatus(controller, goal.id, 'judging', {
      turnCount: turns,
      toolCount: tools,
      tokenCount: inputTokens + outputTokens,
    });

    if (completionSummary !== undefined) {
      const gate = await this.notify.fireBeforeGoalComplete(goal, completionSummary, output);
      if (gate.rejected) {
        const reason = gate.reason ?? 'completion rejected';
        this.store.appendEvent(goal.id, 'complete_rejected', { reason });
        if (n >= goal.maxAttempts) {
          if (
            this.setStatus(controller, goal.id, 'exhausted', {
              outputPartial: output,
              verificationLevel: this.exhaustedLevel(goal),
            })
          ) {
            this.notify.fireGoalExhausted(goal, output, null);
          }
          this.release(goal.id, controller);
          return;
        }
        this.setStatus(controller, goal.id, 'retrying');
        const updatedAfterReject = this.store.get(goal.id);
        if (!updatedAfterReject) {
          this.release(goal.id, controller);
          return;
        }
        const retryCtx =
          this.getRetryContext(goal.id) ?? renderGoalPrompt(updatedAfterReject, this.verifier);
        await this.runAttemptLoop(updatedAfterReject, controller, n + 1, retryCtx);
        return;
      }
    }

    const idle = owesWork(this.verifier, goal, tools, this.verifyOnly);
    const ok = await this.judgeAttempt(goal.id, n, output, completionSummary, controller, idle);
    if (ok) {
      this.release(goal.id, controller);
      return;
    }

    const updated = this.store.get(goal.id);
    if (!updated) {
      this.release(goal.id, controller);
      return;
    }

    if (updated.status === 'retrying') {
      const attempts = this.store.getAttempts(goal.id);
      const lastVerdict = attempts[attempts.length - 1]?.verdict ?? null;
      const nextStrategy = lastVerdict ? classifyFailure(attempts, lastVerdict) : undefined;
      if (nextStrategy === 'clarify') {
        const parked = this.setStatus(controller, goal.id, 'needs_clarification');
        const gaps = lastVerdict?.perCriterion
          .filter((c) => c.gap)
          .map((c) => c.gap)
          .join('; ');
        if (parked) {
          this.notify.fireGoalNeedsClarification(
            goal.id,
            gaps?.length ? gaps : 'clarification needed',
          );
        }
        this.release(goal.id, controller);
        return;
      }
      const ctx = this.getRetryContext(goal.id);
      if (!ctx) {
        this.release(goal.id, controller);
        return;
      }
      await this.runAttemptLoop(updated, controller, n + 1, ctx, nextStrategy);
      return;
    }

    // exhausted / needs_clarification / any other terminal status.
    this.release(goal.id, controller);
  }

  /**
   * Submit a steer message to a running goal. Also accepted while the goal is
   * judging or retrying — the run loop is still alive between attempts, so the
   * steer queues via activeRunState and lands in the next attempt's first message.
   */
  steer(goalId: string, message: string): boolean {
    const status = this.store.get(goalId)?.status;
    if (!status || !GOAL_LIVE_STATUSES.includes(status)) return false;

    const formatted = `[USER STEER] ${message}`;
    const sink = this.activeSteerSinks.get(goalId);
    if (sink) {
      // Live attempt: hand the steer to the loop's iteration seam.
      sink.push(formatted);
    } else {
      // Between attempts: queue it for the next attempt's first message.
      const state = this.activeRunState.get(goalId);
      if (state) state.queuedSteers.push(formatted);
    }

    this.store.appendEvent(goalId, 'steer', {
      message,
      timestamp: Date.now(),
    });
    return true;
  }

  /** Ask a goal through `steer` (./ask); `answer` reads its reply, `askState` the latest question. */
  ask(goalId: string, text: string): AskResult {
    return askGoal((id, m) => this.steer(id, m), this.store, goalId, text);
  }
  answer(goalId: string, qid: string): string | null {
    return findAnswer(this.store.getEvents(goalId), qid);
  }
  readonly askState = (goalId: string): AskState | null => goalAskState(this.store, goalId);

  /**
   * Cancel a goal that is planning, running, judging or retrying — whichever
   * runner executes it, so it returns true for a goal live on another runner
   * too. The `cancelled` row is the signal: this runner aborts its own run at
   * once; the owner of a run elsewhere aborts on its next heartbeat or phase
   * boundary (`endIfStopped`), and `updateRunStatus` keeps it from writing over
   * the cancel. Pinned by __tests__/cancel-lease.test.ts.
   */
  cancel(goalId: string): boolean {
    const goal = this.store.get(goalId);
    if (!goal) return false;
    if (
      goal.status !== 'planning' &&
      goal.status !== 'running' &&
      goal.status !== 'judging' &&
      goal.status !== 'retrying'
    ) {
      return false;
    }

    const state = this.activeRunState.get(goalId);
    const outputPartial = state?.getPartial() ?? '';

    const controller = this.activeRuns.get(goalId);
    if (controller) controller.abort();
    this.activeRuns.delete(goalId);
    this.activeRunState.delete(goalId);
    this.activeSteerSinks.delete(goalId);

    // Only persist a non-empty partial so cancelling early doesn't overwrite with ''.
    // Unconditional on purpose: anyone may cancel, whoever holds the lease.
    this.store.updateStatus(goalId, 'cancelled', outputPartial ? { outputPartial } : undefined);
    this.ws.parked(goalId, 'cancelled');
    return true;
  }

  /**
   * Resume a failed/cancelled/interrupted goal. The claim is one conditional
   * UPDATE (`LeasedGoalStore.resumeGoal`): resumable status → `running`, resume
   * count +1 and a NEW run lease, atomically — so of two processes resuming the
   * same goal exactly one wins, and a run still unwinding from before (even on
   * this runner) holds a superseded lease and stands down. Pinned by
   * __tests__/lease.test.ts and __tests__/cancel-lease.test.ts.
   */
  async resume(goalId: string): Promise<boolean> {
    if (this.shuttingDown) return false;
    // Read only for the resume note below; the decision is the atomic claim.
    const before = this.store.get(goalId);
    const controller = this.newRun();
    if (!this.store.resumeGoal(goalId, controller.lease)) return false;

    const refreshed = this.store.get(goalId);
    if (!refreshed) return false;

    // Store-only construction: no loop-bearing runner. Fall back to startGoal.
    if (!this.runAttempt) {
      await this.startGoal(goalId);
      return true;
    }

    // Never ran (no attempt rows) — a fresh attempt 1 is the right resume.
    const attempts = this.store.getAttempts(goalId);
    if (attempts.length === 0) {
      await this.startGoal(goalId);
      return true;
    }

    // Re-enter the loop at the SAME latest attempt n with its existing session
    // key (runAttemptLoop derives the key from n). The saveAttempt guard keeps
    // this idempotent — no new attempt row, no incremented n.
    const latest = attempts[attempts.length - 1];
    if (!latest) return false;
    const n = latest.n;
    this.activeRuns.set(goalId, controller);
    this.ensureHeartbeat();
    this.ws.prefetch(goalId, controller.lease);
    const resumeNote = `The goal run was interrupted: ${refreshed.errorText ?? before?.status ?? 'interrupted'}. Review prior progress and continue.`;
    this.track(
      this.detached(() => this.runAttemptLoop(refreshed, controller, n, resumeNote)),
      controller,
    );
    return true;
  }

  /**
   * Judge an attempt's output against the acceptance criteria.
   * Returns whether the goal converged.
   */
  async judgeAttempt(
    goalId: string,
    attemptN: number,
    output: string,
    summary?: string,
    run?: RunController,
    noWork = false,
  ): Promise<boolean> {
    const goal = this.store.get(goalId);
    if (!goal) return false;

    // A goal with a lock is verified against it, by the verifier, never by the legacy judge. With no
    // lock (or no verifier wired) everything below is the pre-verifier path, unchanged (R14).
    // `noWork`: the attempt did nothing, so a stand-in fails it without running the real checks.
    const lock = this.verifier ? (this.store.getLock?.(goalId) ?? null) : null;
    if (this.verifier && lock) {
      const v = noWork ? noWorkVerifier(this.verifier) : this.verifier;
      return this.judgeLocked(goal, lock, attemptN, output, summary, run, v);
    }
    // `required` mode: no lock, no auto-complete (decisions D11, H1).
    const needsLock = this.verifier !== undefined && this.verifierMode === 'required';

    const spec = judgedSpec(goal);

    this.setStatus(run, goalId, 'judging');
    if (needsLock && goal.acceptanceCriteria === null) {
      // Null criteria complete unjudged-in-spirit today; under `required` they go to a person at once.
      this.parkForReview(goal, run, attemptN, REQUIRED_NO_LOCK);
      return false;
    }
    const exec = this.execAcceptanceCheck;
    // A judge model call is billed to this goal, never to whatever async
    // context the run started from (plan background-usage-accounting D10).
    const verdict = await withUsageScope(judgeScope(this.store, goal), () =>
      judge(
        { output, spec, goalText: goal.goalText },
        {
          ...(exec
            ? { execCommand: (cmd) => exec(cmd, { personalityId: goal.personalityId, goalId }) }
            : {}),
          ...(this.judgeCheck ? { judgeCheck: this.judgeCheck } : {}),
        },
      ),
    );

    this.store.updateAttempt(goalId, attemptN, {
      verdict,
      outputMd: output,
      completedAt: Date.now(),
    });

    const attempts = this.store.getAttempts(goalId);
    // Stamped on the completed and exhausted transitions only (single owner: here).
    const level = unlockedLevel(goal, this.verifier, this.verifierMode);

    if (isConverged(verdict, spec.threshold)) {
      if (needsLock) {
        this.parkForReview(goal, run, attemptN, REQUIRED_NO_LOCK);
        return false;
      }
      if (
        this.setStatus(run, goalId, 'completed', {
          outputMd: output,
          completedAt: Date.now(),
          verificationLevel: level,
        })
      ) {
        this.store.appendEvent(goalId, 'done', {
          score: verdict.score,
          attemptN,
        });
        this.notify.fireGoalCompleted(goal, output, summary);
      }
      return true;
    }

    if (attemptN >= goal.maxAttempts) {
      if (
        this.setStatus(run, goalId, 'exhausted', {
          outputPartial: output,
          verificationLevel: level,
        })
      ) {
        this.notify.fireGoalExhausted(goal, output, verdict);
      }
      return false;
    }

    if (isPlateau(attempts, attemptN, verdict)) {
      if (
        this.setStatus(run, goalId, 'exhausted', {
          outputPartial: output,
          verificationLevel: level,
        })
      ) {
        this.notify.fireGoalExhausted(goal, output, verdict);
      }
      return false;
    }

    this.store.appendEvent(goalId, 'complete_rejected', {
      score: verdict.score,
      gaps: rejectionGaps(verdict),
    });
    this.setStatus(run, goalId, 'retrying');

    return false;
  }

  /** The level an exhausted goal is stamped with: a lock never makes an exhausted goal "verified". */
  private exhaustedLevel(goal: Goal): VerificationLevel {
    const locked = this.verifier && this.store.getLock?.(goal.id);
    return locked ? 'unverified' : unlockedLevel(goal, this.verifier, this.verifierMode);
  }

  /**
   * Park the goal on a person (`needs_review`): one lease-checked status write, then the event and the
   * hook, once. False when the write was refused (cancelled, or another run holds the lease): nothing
   * else is written then.
   */
  private parkForReview(
    goal: Goal,
    run: RunController | undefined,
    attemptN: number,
    reason: string,
  ): boolean {
    if (!this.setStatus(run, goal.id, 'needs_review')) return false;
    this.store.appendEvent(goal.id, 'review_requested', { reason, attemptN });
    this.notify.fireGoalAwaitingHuman(goal, { kind: 'review', reason });
    return true;
  }

  /**
   * Verifier-first path of `judgeAttempt`: the verifier runs the locked checks and answers
   * `converged | retry | review`; this maps it onto goal status. The status write is the lease gate:
   * if the goal was cancelled or another run took it while the checks ran, `setStatus('judging')`
   * is refused and NOTHING else is written (pinned by runner-verify.test.ts "lease lost mid-verify
   * writes nothing"). A verifier that throws parks the goal for review (fail closed); one that
   * throws because the run was stopped ends the run quietly. There is no plateau check: a verifier
   * score is the rubric score alone and does not move while checks fail.
   */
  private async judgeLocked(
    goal: Goal,
    lock: GoalCheckLock,
    attemptN: number,
    output: string,
    summary: string | undefined,
    run: RunController | undefined,
    verifier: GoalVerifierPort,
  ): Promise<boolean> {
    const goalId = goal.id;
    // The lease gate comes first: a lost lease runs no docker, writes no verify_start and no evidence.
    if (!this.setStatus(run, goalId, 'judging')) return false;
    this.store.appendEvent(goalId, 'verify_start', { attemptN, lockSha256: lock.payloadSha256 });
    const signal = run?.signal ?? new AbortController().signal;

    let result: GoalVerifyResult;
    try {
      result = await withUsageScope(judgeScope(this.store, goal), () =>
        verifier.verify({
          goal,
          attemptN,
          output,
          ...(summary === undefined ? {} : { summary }),
          signal,
        }),
      );
    } catch (err) {
      if (run && this.endIfStopped(goalId, run)) return false;
      if (run && this.stoppedByShutdown(run)) {
        this.interruptForShutdown(goalId, run, output);
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (!this.setStatus(run, goalId, 'judging')) return false;
      this.store.appendEvent(goalId, 'error', { error: msg, code: 'verify_failed' });
      this.parkForReview(goal, run, attemptN, `Verification failed: ${msg}`);
      return false;
    }

    if (!this.setStatus(run, goalId, 'judging')) return false;

    const { decision, reviewReason, level, verifiedSha, verdict } = splitResult(result);
    this.store.updateAttempt(goalId, attemptN, {
      verdict,
      outputMd: output,
      completedAt: Date.now(),
    });
    this.store.appendEvent(
      goalId,
      'verify_done',
      verifyDonePayload(attemptN, lock.payloadSha256, result),
    );

    if (decision === 'converged') {
      if (
        this.setStatus(run, goalId, 'completed', {
          outputMd: output,
          completedAt: Date.now(),
          ...verifiedStamp(level, verifiedSha),
        })
      ) {
        this.store.appendEvent(goalId, 'done', { score: verdict.score, attemptN });
        this.notify.fireGoalCompleted(goal, output, summary);
      }
      return true;
    }

    if (decision === 'review') {
      this.parkForReview(goal, run, attemptN, reviewReason ?? 'Verification needs a person');
      return false;
    }

    if (attemptN >= goal.maxAttempts) {
      if (this.setStatus(run, goalId, 'exhausted', exhaustedInfo(output, verdict))) {
        this.notify.fireGoalExhausted(goal, output, verdict);
      }
      return false;
    }

    this.store.appendEvent(goalId, 'complete_rejected', {
      score: verdict.score,
      gaps: rejectionGaps(verdict),
    });
    this.setStatus(run, goalId, 'retrying');
    return false;
  }

  /**
   * Recover orphaned goals on boot: mark `interrupted` every active goal whose
   * lease went quiet for `staleMs` (`LeasedGoalStore.interruptStale`). Goals a
   * live runner — this one or another process's — is heartbeating are left
   * alone. Pinned by __tests__/lease.test.ts.
   */
  recoverOrphans(): void {
    this.ws.interrupted(this.store.interruptStale(this.staleMs));
  }

  /**
   * Get the retry context for the next attempt.
   */
  getRetryContext(goalId: string): string | null {
    return retryContextFor(this.store, this.verifier !== undefined, goalId);
  }
}
