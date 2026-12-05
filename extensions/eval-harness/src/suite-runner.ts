import { join } from 'node:path';
import type { PoolOptions, runPool } from '@ethosagent/batch-runner';
import type { AgentLoop } from '@ethosagent/core';
import type { DockerSandbox } from '@ethosagent/sandbox-docker';
import type { LLMProvider, ModelTierName, Storage } from '@ethosagent/types';
import type { CheckerContext, CheckerResult, CheckerSpec } from './checkers';
import { taskCheckerContext } from './checkers/task-context';
import { copyTree } from './copy-tree';
import { COVERAGE_THRESHOLD, INFRA_INVALID_RATE } from './score';
import type { LoadedTask } from './suite/loader';
import {
  type AgentPhase,
  type AttemptExecution,
  attemptKey,
  attemptSeedUint32,
  type ChargedUsage,
  type CheckPhase,
  callsJudge,
  drainTurn,
  infraBackoff,
  isAbortError,
  MAX_INFRA_RETRIES,
  mergeAbortSignals,
  NO_CHECK,
  neverAbortedPool,
  noopDisposeHome,
  type TurnCollect,
  throwIfAborted,
  toolCallsFromEvents,
} from './suite-runner-attempt';
import { type BatchGrader, gradePending, type PendingGrade } from './suite-runner-batch';
import { attemptRow, errorAttemptRow } from './suite-runner-rows';

export { attemptSeedUint32 } from './suite-runner-attempt';

export type AttemptOutcome =
  | 'pass'
  | 'fail'
  | 'timeout'
  | 'budget_exceeded'
  | 'infra_error'
  | 'agent_error';

export type RunStatus = 'completed' | 'budget_stopped' | 'invalid' | 'failed';

export interface ResolvedAttempt {
  attemptId: string;
  task: LoadedTask;
  suiteId: string;
  attempt: number;
}

export interface PersonalitySnapshot {
  files: Map<string, string>;
  hash: string;
}

export interface ResolvedRunSpec {
  runId: string;
  runSeed: string;
  trigger: 'cli' | 'nightly' | 'weekly' | 'monthly' | 'api';
  budgetUsd: number;
  concurrency: number;
  plannedAttempts: number;
  p90CostPerTask: number;
  attempts: ResolvedAttempt[];
  storage: Storage;
  runDir: string;
  personalitySnap: PersonalitySnapshot;
  agentModel: string;
  sandbox: Pick<DockerSandbox, 'run' | 'isAvailable'>;
  temperature?: number;
  tierOverride?: ModelTierName;
  /** `'listed'` runs attempts in spec order; default shuffles via `runSeed`. */
  attemptOrder?: 'listed' | 'shuffled';
  /** Rubric judge; must differ from `agentModel` (`resolveRubricJudge`). */
  judge?: LLMProvider;
}

export interface NewRunRow {
  runId: string;
  trigger: ResolvedRunSpec['trigger'];
  plannedAttempts: number;
  budgetUsd: number;
  startedAt: number;
}

export interface AttemptRow {
  attemptId: string;
  runId: string;
  suiteId: string;
  taskId: string;
  split: LoadedTask['split'];
  /** `task.manifest.source.kind`; always set by `SuiteRunner`, optional for other producers. */
  source?: LoadedTask['manifest']['source']['kind'];
  attempt: number;
  outcome: AttemptOutcome;
  score: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  graderCostUsd: number;
  latencyMs: number;
  toolCalls: number;
  infraRetries: number;
  escalations: number;
  seed: number;
  checkerDetail: string;
  finalText?: string;
  createdAt: number;
}

export interface RunFinish {
  status: RunStatus;
  /** Set when the budget stopped the run, whatever `status` became (U9). */
  stopReason?: 'budget_stopped';
  spentUsd: number;
  graderCostUsd: number;
  completedAttempts: number;
  infraErrorRate: number;
  finishedAt: number;
}

/** What `SuiteRunner.run` returns; `runEvalSuite` turns it into a `RunSummary` (run-spec.ts). */
export interface SuiteRunResult {
  runId: string;
  status: RunStatus;
  stopReason?: 'budget_stopped';
  plannedAttempts: number;
  completedAttempts: number;
  spentUsd: number;
  graderCostUsd: number;
  infraErrorRate: number;
}

export interface EvalResultSink {
  startRun(row: NewRunRow): void;
  recordAttempt(row: AttemptRow): void;
  finishRun(runId: string, fin: RunFinish): void;
  /**
   * Resume (plan C5): the `(taskId, attempt)` pairs already recorded for
   * `runId`. `SuiteRunner.run` skips them. Optional: a sink without it runs
   * every attempt.
   */
  existingAttempts?(runId: string): Array<{ taskId: string; attempt: number }>;
}

export interface EvalHome {
  root: string;
  workspace: string;
  personalityHash: string;
  dispose(): Promise<void>;
}

export interface EvalLoopHandle {
  loop: AgentLoop;
  dispose(): Promise<void>;
}

export type PrepareHomeFn = (
  attemptId: string,
  snap: PersonalitySnapshot,
  task: LoadedTask,
) => Promise<EvalHome>;

export type CreateLoopFn = (home: EvalHome, task: LoadedTask) => Promise<EvalLoopHandle>;

export type CheckerFn = (spec: CheckerSpec, ctx: CheckerContext) => Promise<CheckerResult>;

export interface SuiteRunnerDeps {
  pool: typeof runPool;
  sink: EvalResultSink;
  prepareHome: PrepareHomeFn;
  createLoop: CreateLoopFn;
  checker: CheckerFn;
  now: () => number;
  onError?: (e: unknown) => void;
  /** Grades `handles` tasks in one post-pool batch instead of `checker` (plan 02b D7). */
  batchGrader?: BatchGrader;
}

export class SuiteRunner {
  constructor(private readonly deps: SuiteRunnerDeps) {}

  async run(spec: ResolvedRunSpec, signal?: AbortSignal): Promise<SuiteRunResult> {
    const recorded = new Set<string>();
    if (this.deps.sink.existingAttempts) {
      for (const done of this.deps.sink.existingAttempts(spec.runId)) {
        recorded.add(attemptKey(done.taskId, done.attempt));
      }
    }
    const pending = spec.attempts.filter(
      (work) => !recorded.has(attemptKey(work.task.manifest.id, work.attempt)),
    );
    const resumedAttempts = spec.attempts.length - pending.length;

    const startedAt = this.deps.now();
    this.deps.sink.startRun({
      runId: spec.runId,
      trigger: spec.trigger,
      plannedAttempts: spec.plannedAttempts,
      budgetUsd: spec.budgetUsd,
      startedAt,
    });

    // Limitation: a resumed run's spend and infra-error rate cover only the
    // attempts run by this call; the port returns no outcome or cost for the
    // rows already recorded.
    let spentUsd = 0;
    let graderCostUsd = 0;
    let completedAttempts = resumedAttempts;
    let ranAttempts = 0;
    let infraErrors = 0;
    let budgetStopped = false;
    let callerAborted = false;
    let inFlight = 0;
    let budgetGate = Promise.resolve();
    const runBudgetStop = new AbortController();
    // A failed `recordAttempt` (dead store) stops new paid attempts.
    const deadStoreStop = new AbortController();
    const callerSignal = signal ?? neverAbortedPool;
    const poolSignal = AbortSignal.any([
      mergeAbortSignals(signal, runBudgetStop.signal),
      deadStoreStop.signal,
    ]);

    const poolOpts: PoolOptions = {
      concurrency: spec.concurrency,
      signal: poolSignal,
      ...(spec.attemptOrder !== 'listed' ? { order: { seed: spec.runSeed } } : {}),
    };

    const applyCost = (cost: Pick<AttemptRow, 'costUsd' | 'graderCostUsd'>): void => {
      spentUsd += cost.costUsd + cost.graderCostUsd;
      graderCostUsd += cost.graderCostUsd;
    };

    // D15 gate: admissions run one at a time, so each projection sees the
    // spend and reservations of every attempt admitted before it.
    const withGate = async <T>(decide: () => T): Promise<T> => {
      let gateRelease: () => void = () => {};
      const gateWait = budgetGate;
      budgetGate = new Promise<void>((resolve) => {
        gateRelease = resolve;
      });
      await gateWait;
      try {
        return decide();
      } finally {
        gateRelease();
      }
    };
    /** `reserved` attempts at p90 on top of the spend so far; a refusal stops the run. */
    const overBudget = (reserved: number): boolean => {
      if (spentUsd + reserved * spec.p90CostPerTask <= spec.budgetUsd) return false;
      budgetStopped = true;
      runBudgetStop.abort();
      return true;
    };
    // An agent-phase infra retry is a new paid turn (final review I1): it goes
    // back through the gate. The attempt still holds its own `inFlight` slot,
    // so the projection reserves `inFlight`, not `inFlight + 1`.
    const readmitRetry = (): Promise<boolean> =>
      withGate(() => !poolSignal.aborted && !overBudget(inFlight));

    // Attempts whose artefact waits for the post-pool batch grade (D7); held in
    // memory only, so a crash loses them and a resume re-runs them.
    const pendingGrades: PendingGrade[] = [];
    let workerError: unknown;
    const failStore = (recordErr: unknown): void => {
      this.deps.onError?.(recordErr);
      if (workerError === undefined) workerError = recordErr;
      deadStoreStop.abort();
    };
    await this.deps.pool(
      pending,
      async (work, poolWorkerSignal) => {
        if (poolWorkerSignal.aborted) {
          if (callerSignal.aborted && !budgetStopped) callerAborted = true;
          return;
        }

        const allowed = await withGate(() => {
          if (poolWorkerSignal.aborted) {
            if (callerSignal.aborted && !budgetStopped) callerAborted = true;
            return false;
          }
          if (overBudget(inFlight + 1)) return false;
          inFlight += 1;
          return true;
        });
        if (!allowed) return;

        let disposeHome: (() => Promise<void>) | undefined;
        try {
          throwIfAborted(callerSignal);
          const result = await this.runAttemptWithRetries(
            spec,
            work,
            callerSignal,
            applyCost,
            readmitRetry,
          );
          if (result) {
            disposeHome = result.disposeHome;
            if (result.cancelled) {
              callerAborted = true;
              return;
            }
            if (result.artefact !== undefined) {
              const { row, artefact, note } = result;
              pendingGrades.push({ row, task: work.task, artefact, ...(note ? { note } : {}) });
              return;
            }
            try {
              this.deps.sink.recordAttempt(result.row);
            } catch (recordErr) {
              failStore(recordErr);
              throw recordErr;
            }
            completedAttempts += 1;
            ranAttempts += 1;
            if (result.row.outcome === 'infra_error') infraErrors += 1;
          }
        } catch (err) {
          if (workerError === undefined) {
            this.deps.onError?.(err);
            const row = errorAttemptRow(spec, work, err, this.deps.now);
            applyCost(row);
            try {
              this.deps.sink.recordAttempt(row);
              completedAttempts += 1;
              ranAttempts += 1;
            } catch (recordErr) {
              failStore(recordErr);
              throw recordErr;
            }
          } else {
            throw err;
          }
        } finally {
          inFlight -= 1;
          if (disposeHome) {
            try {
              await disposeHome();
            } catch (err) {
              this.deps.onError?.(err);
            }
          }
        }
      },
      poolOpts,
    );

    // D7: graded rows go through the sink, the one attempt writer, before the
    // infra rate and status below are computed and before `finishRun`.
    const grader = this.deps.batchGrader;
    if (grader !== undefined && pendingGrades.length > 0 && workerError === undefined) {
      const graded = await gradePending(pendingGrades, grader, callerSignal, this.deps.onError);
      for (const { row, graderCostUsd: gradeCost } of graded) {
        applyCost({ costUsd: 0, graderCostUsd: gradeCost });
        try {
          this.deps.sink.recordAttempt(row);
        } catch (recordErr) {
          failStore(recordErr);
          break;
        }
        completedAttempts += 1;
        ranAttempts += 1;
        if (row.outcome === 'infra_error') infraErrors += 1;
      }
      if (callerSignal.aborted && !budgetStopped) callerAborted = true;
    }

    const infraErrorRate = ranAttempts > 0 ? infraErrors / ranAttempts : 0;
    let status: RunStatus = workerError !== undefined ? 'failed' : 'completed';
    if (workerError === undefined) {
      if (callerAborted) {
        status = 'failed';
      } else if (budgetStopped) {
        status = 'budget_stopped';
      }
      const coverage = spec.plannedAttempts > 0 ? completedAttempts / spec.plannedAttempts : 0;
      if (
        (status === 'budget_stopped' && coverage < COVERAGE_THRESHOLD) ||
        (status !== 'failed' && infraErrorRate > INFRA_INVALID_RATE)
      ) {
        status = 'invalid';
      }
    }

    const summary: SuiteRunResult = {
      runId: spec.runId,
      status,
      ...(budgetStopped && !callerAborted && workerError === undefined
        ? { stopReason: 'budget_stopped' as const }
        : {}),
      plannedAttempts: spec.plannedAttempts,
      completedAttempts,
      spentUsd,
      graderCostUsd,
      infraErrorRate,
    };

    this.deps.sink.finishRun(spec.runId, {
      status,
      ...(summary.stopReason !== undefined ? { stopReason: summary.stopReason } : {}),
      spentUsd,
      graderCostUsd,
      completedAttempts,
      infraErrorRate,
      finishedAt: this.deps.now(),
    });

    if (workerError !== undefined) {
      throw workerError;
    }

    return summary;
  }

  /**
   * D10 infra retries, at most `MAX_INFRA_RETRIES` per attempt (final review I1):
   * - the agent phase hit infra (setup failure, provider error event): the
   *   home is disposed and, after the backoff, the whole attempt re-runs, but
   *   only if `readmitRetry` (the run's D15 gate) admits a new paid turn; a
   *   refusal keeps the `infra_error` row and budget-stops the run;
   * - the agent turn completed and only the checker returned infra: the
   *   checker alone re-runs against the same workspace; the home stays.
   * Every try's cost goes through `applyCost` and is summed into the row, so
   * the row stores what the run was charged.
   */
  private async runAttemptWithRetries(
    spec: ResolvedRunSpec,
    work: ResolvedAttempt,
    callerSignal: AbortSignal,
    applyCost: (cost: Pick<AttemptRow, 'costUsd' | 'graderCostUsd'>) => void,
    readmitRetry: () => Promise<boolean>,
  ): Promise<AttemptExecution | null> {
    let infraRetries = 0;
    let pendingAfterAbort: AttemptExecution | null = null;
    const charged: ChargedUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0, graderCostUsd: 0 };
    for (;;) {
      if (callerSignal.aborted) {
        return pendingAfterAbort;
      }
      const agent = await this.runAgentPhase(spec, work, callerSignal);
      const usage = agent.collect.usage;
      if (usage) {
        charged.inputTokens += usage.input_tokens;
        charged.outputTokens += usage.output_tokens;
        charged.costUsd += usage.estimated_cost_usd;
        applyCost({ costUsd: usage.estimated_cost_usd, graderCostUsd: 0 });
      }
      const homeRef = agent.home;
      const disposeHome = async (): Promise<void> => {
        if (homeRef) {
          await homeRef.dispose();
        }
      };
      if (agent.collect.outcome !== 'infra_error') {
        return this.checkWithRetries(
          spec,
          work,
          callerSignal,
          applyCost,
          readmitRetry,
          agent,
          charged,
          infraRetries,
          disposeHome,
        );
      }
      const built = attemptRow(spec, work, agent, NO_CHECK, charged, this.deps.now);
      const row = { ...built.row, infraRetries };
      if (infraRetries >= MAX_INFRA_RETRIES) {
        return { row, disposeHome };
      }
      // A re-run prepares a fresh home, so this one goes before the backoff.
      try {
        await disposeHome();
      } catch (err) {
        this.deps.onError?.(err);
      }
      const afterBackoff = {
        row: { ...row, infraRetries: infraRetries + 1 },
        disposeHome: noopDisposeHome,
      };
      if (!(await infraBackoff(callerSignal, infraRetries))) {
        return afterBackoff;
      }
      pendingAfterAbort = afterBackoff;
      if (callerSignal.aborted) {
        return pendingAfterAbort;
      }
      if (!(await readmitRetry())) {
        return { row, disposeHome: noopDisposeHome };
      }
      infraRetries += 1;
    }
  }

  /**
   * Grade a completed agent phase; a checker infra result re-runs the checker
   * alone. A checker that calls the paid rubric judge re-enters the D15 gate
   * first, like an agent retry; a refusal keeps the `infra_error` row.
   */
  private async checkWithRetries(
    spec: ResolvedRunSpec,
    work: ResolvedAttempt,
    callerSignal: AbortSignal,
    applyCost: (cost: Pick<AttemptRow, 'costUsd' | 'graderCostUsd'>) => void,
    readmitRetry: () => Promise<boolean>,
    agent: AgentPhase,
    charged: ChargedUsage,
    infraRetriesSoFar: number,
    disposeHome: () => Promise<void>,
  ): Promise<AttemptExecution> {
    let infraRetries = infraRetriesSoFar;
    let pendingAfterAbort: AttemptExecution | null = null;
    for (;;) {
      if (pendingAfterAbort && callerSignal.aborted) {
        return pendingAfterAbort;
      }
      const check = await this.runCheckPhase(spec, work, callerSignal, agent);
      charged.graderCostUsd += check.result.graderCostUsd;
      applyCost({ costUsd: 0, graderCostUsd: check.result.graderCostUsd });
      const built = attemptRow(spec, work, agent, check, charged, this.deps.now);
      const row = { ...built.row, infraRetries };
      if (built.cancelled) {
        return { row, disposeHome, cancelled: true };
      }
      if (row.outcome !== 'infra_error' || infraRetries >= MAX_INFRA_RETRIES) {
        return {
          row,
          disposeHome,
          ...(check.artefact !== undefined ? { artefact: check.artefact } : {}),
          ...(check.note !== undefined ? { note: check.note } : {}),
        };
      }
      const afterBackoff = { row: { ...row, infraRetries: infraRetries + 1 }, disposeHome };
      if (!(await infraBackoff(callerSignal, infraRetries))) {
        return afterBackoff;
      }
      pendingAfterAbort = afterBackoff;
      if (callerSignal.aborted) {
        return pendingAfterAbort;
      }
      if (callsJudge(work.task.manifest.checker) && !(await readmitRetry())) {
        return { row, disposeHome };
      }
      infraRetries += 1;
    }
  }

  /** Home, loop and the agent's turns; no checker. */
  private async runAgentPhase(
    spec: ResolvedRunSpec,
    work: ResolvedAttempt,
    callerSignal: AbortSignal,
  ): Promise<AgentPhase> {
    const started = this.deps.now();
    const task = work.task;
    const attemptAbort = new AbortController();
    let timedOut = false;
    const timeoutMs = task.manifest.env.timeoutSec * 1000;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      attemptAbort.abort();
    }, timeoutMs);

    const seed = attemptSeedUint32(spec.runSeed, task.manifest.id, work.attempt);
    let home: EvalHome | undefined;
    let loopHandle: EvalLoopHandle | undefined;

    const attemptSignal = mergeAbortSignals(callerSignal, attemptAbort.signal);

    const baseRunOpts = {
      sessionKey: `eval:${work.attemptId}`,
      personalityId: task.manifest.personality,
      roomAudience: 'private' as const,
      seed,
      abortSignal: attemptSignal,
      ...(spec.temperature !== undefined ? { temperature: spec.temperature } : {}),
      ...(spec.tierOverride !== undefined ? { tierOverride: spec.tierOverride } : {}),
    };

    const collect: TurnCollect = {
      text: '',
      toolCalls: 0,
      usage: null,
      escalations: 0,
      events: [],
    };

    try {
      throwIfAborted(callerSignal);
      try {
        home = await this.deps.prepareHome(work.attemptId, spec.personalitySnap, task);
        loopHandle = await this.deps.createLoop(home, task);
      } catch (setupErr) {
        // Docker down, image pull, Storage: the harness failed, not the agent.
        if (!callerSignal.aborted) {
          collect.outcome = 'infra_error';
          collect.outcomeDetail = `setup failed: ${errorMessage(setupErr)}`;
        }
        throw setupErr;
      }

      await drainTurn(
        loopHandle.loop,
        task.manifest.input.prompt,
        baseRunOpts,
        collect,
        task.manifest.budget,
        attemptAbort,
      );
      if (timedOut && collect.outcome === undefined) {
        collect.outcome = 'timeout';
      } else if (collect.outcome === undefined && attemptAbort.signal.aborted) {
        collect.outcome = 'budget_exceeded';
      }

      const turns = task.manifest.input.turns ?? [];
      for (const turn of turns) {
        if (collect.outcome !== undefined || timedOut) break;
        throwIfAborted(callerSignal);
        await drainTurn(
          loopHandle.loop,
          turn,
          baseRunOpts,
          collect,
          task.manifest.budget,
          attemptAbort,
        );
        if (timedOut && collect.outcome === undefined) {
          collect.outcome = 'timeout';
        } else if (collect.outcome === undefined && attemptAbort.signal.aborted) {
          collect.outcome = 'budget_exceeded';
        }
      }
    } catch (err) {
      this.deps.onError?.(err);
      if (collect.outcome === undefined && !(callerSignal.aborted && !timedOut)) {
        collect.outcome = isAbortError(err) ? 'timeout' : 'agent_error';
      }
    } finally {
      clearTimeout(timeoutId);
      if (loopHandle) {
        try {
          await loopHandle.dispose();
        } catch (err) {
          this.deps.onError?.(err);
        }
        loopHandle = undefined;
      }
    }

    return { started, seed, home, collect, callerSignal, attemptSignal };
  }

  /**
   * Copy the task's `checker/` beside the workspace and run the checker once;
   * a batch-graded task (D7) instead collects its artefact, graded after the pool.
   */
  private async runCheckPhase(
    spec: ResolvedRunSpec,
    work: ResolvedAttempt,
    callerSignal: AbortSignal,
    agent: AgentPhase,
  ): Promise<CheckPhase> {
    const task = work.task;
    const { home, collect } = agent;
    const checkerMount = join(home?.root ?? join(spec.runDir, work.attemptId), 'checker');
    const workspace = home?.workspace ?? join(spec.runDir, work.attemptId, 'workspace');
    const checkerSrc = join(task.dir, 'checker');
    let result: CheckerResult = NO_CHECK.result;
    let ran = false;
    let artefact: string | undefined;
    let note: string | undefined;
    const batch = this.deps.batchGrader?.handles(task) ? this.deps.batchGrader : undefined;

    try {
      throwIfAborted(callerSignal);
      if (home && batch === undefined) {
        // `copyTree` overlays, so clear the mount first: the checker sees the
        // task's `checker/` and nothing left there before (final review M5).
        if (await spec.storage.exists(checkerMount)) {
          await spec.storage.remove(checkerMount, { recursive: true });
        }
        await copyTree(spec.storage, checkerSrc, checkerMount);
      }

      if (collect.outcome === undefined) {
        try {
          const toolCalls = toolCallsFromEvents(collect.events);
          if (batch !== undefined) {
            const got = await batch.collect(task, workspace, agent.attemptSignal);
            if ('artefact' in got) ({ artefact, note } = got);
            else result = got;
          } else {
            result = await this.deps.checker(
              task.manifest.checker,
              taskCheckerContext(task, {
                workspaceDir: workspace,
                checkerDir: checkerMount,
                finalText: collect.text,
                toolCalls,
                sandbox: spec.sandbox,
                agentModel: spec.agentModel,
                signal: agent.attemptSignal,
                ...(spec.judge !== undefined ? { judge: spec.judge } : {}),
              }),
            );
          }
          ran = !callerSignal.aborted;
        } catch (err) {
          this.deps.onError?.(err);
          result = {
            pass: false,
            score: 0,
            detail: err instanceof Error ? err.message : String(err),
            graderCostUsd: 0,
            infra: true,
          };
        }
      }
    } catch (err) {
      this.deps.onError?.(err);
      if (collect.outcome === undefined && !callerSignal.aborted) {
        collect.outcome = 'agent_error';
      }
      result = {
        pass: false,
        score: 0,
        detail: err instanceof Error ? err.message : String(err),
        graderCostUsd: 0,
        infra: false,
      };
    }
    return {
      result,
      ran,
      ...(artefact !== undefined ? { artefact } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
