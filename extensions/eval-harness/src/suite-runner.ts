import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { addUsage, type PoolOptions, type runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop } from '@ethosagent/core';
import type { DockerSandbox } from '@ethosagent/sandbox-docker';
import type { DryRunToolPlan, ModelTierName, Storage } from '@ethosagent/types';
import { answerSuffix } from '@ethosagent/types';
import type { CheckerContext, CheckerResult, CheckerSpec } from './checkers';
import { collectDryRunPlan } from './dry-run-plan';
import type { LoadedTask } from './suite/loader';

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
  trigger: 'cli' | 'nightly' | 'weekly' | 'api';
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
  spentUsd: number;
  graderCostUsd: number;
  completedAttempts: number;
  infraErrorRate: number;
  finishedAt: number;
}

export interface RunSummary {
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
}

const INFRA_BACKOFF_MS = [5_000, 30_000] as const;
const MAX_INFRA_RETRIES = 2;
const COVERAGE_THRESHOLD = 0.8;
const INFRA_INVALID_RATE = 0.05;

/** Preimage: `runSeed` NUL `taskId` NUL decimal `attempt` (see D6 / task C4). */
export function attemptSeedUint32(runSeed: string, taskId: string, attempt: number): number {
  return createHash('sha256')
    .update(runSeed)
    .update('\0')
    .update(taskId)
    .update('\0')
    .update(String(attempt))
    .digest()
    .readUInt32BE(0);
}

async function copyTree(storage: Storage, srcDir: string, destDir: string): Promise<void> {
  if (!(await storage.exists(srcDir))) return;
  await storage.mkdir(destDir);
  for (const entry of await storage.listEntries(srcDir)) {
    const src = join(srcDir, entry.name);
    const dest = join(destDir, entry.name);
    if (entry.isDir) {
      await copyTree(storage, src, dest);
    } else {
      const bytes = await storage.readBytes(src);
      if (bytes !== null) {
        await storage.mkdir(dirname(dest));
        await storage.write(dest, bytes);
      }
    }
  }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  return err instanceof Error && err.name === 'AbortError';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface TurnCollect {
  text: string;
  toolCalls: number;
  usage: ReturnType<typeof addUsage> | null;
  escalations: number;
  events: AgentEvent[];
  outcome?: AttemptOutcome;
}

async function drainTurn(
  loop: AgentLoop,
  prompt: string,
  runOpts: Parameters<AgentLoop['run']>[1],
  collect: TurnCollect,
  budget: LoadedTask['manifest']['budget'],
  attemptAbort: AbortController,
): Promise<void> {
  try {
    // audience: private-by-design (synthetic eval tasks)
    for await (const event of loop.run(prompt, runOpts)) {
      collect.events.push(event);
      switch (event.type) {
        case 'text_delta':
          collect.text += event.text;
          break;
        case 'done':
          collect.text += answerSuffix(collect.text, event.text);
          break;
        case 'usage': {
          collect.usage = addUsage(collect.usage, event);
          const cost = collect.usage.estimated_cost_usd;
          if (cost > budget.maxCostUsd) {
            attemptAbort.abort();
            collect.outcome = 'budget_exceeded';
          }
          break;
        }
        case 'tool_end':
          collect.toolCalls += 1;
          if (collect.toolCalls > budget.maxToolCalls) {
            attemptAbort.abort();
            collect.outcome = 'budget_exceeded';
          }
          break;
        case 'tier_escalation':
          collect.escalations += 1;
          break;
        default:
          break;
      }
    }
  } catch (err) {
    if (isAbortError(err)) {
      return;
    }
    collect.outcome = 'agent_error';
    throw err;
  }
}

function toolCallsFromEvents(events: AgentEvent[]): Array<{ name: string; ok: boolean }> {
  const plan: DryRunToolPlan[] = collectDryRunPlan(events);
  if (plan.length > 0) {
    return plan.map((call) => ({ name: call.toolName, ok: true }));
  }
  const calls: Array<{ name: string; ok: boolean }> = [];
  for (const event of events) {
    if (event.type === 'tool_end') {
      calls.push({ name: event.toolName, ok: event.ok });
    }
  }
  return calls;
}

export class SuiteRunner {
  constructor(private readonly deps: SuiteRunnerDeps) {}

  async run(spec: ResolvedRunSpec, signal?: AbortSignal): Promise<RunSummary> {
    const startedAt = this.deps.now();
    this.deps.sink.startRun({
      runId: spec.runId,
      trigger: spec.trigger,
      plannedAttempts: spec.plannedAttempts,
      budgetUsd: spec.budgetUsd,
      startedAt,
    });

    let spentUsd = 0;
    let graderCostUsd = 0;
    let completedAttempts = 0;
    let infraErrors = 0;
    let budgetStopped = false;
    let inFlight = 0;

    const poolOpts: PoolOptions = {
      concurrency: spec.concurrency,
      signal,
      order: { seed: spec.runSeed },
    };

    await this.deps.pool(
      spec.attempts,
      async (work) => {
        const projected = spentUsd + (inFlight + 1) * spec.p90CostPerTask;
        if (projected > spec.budgetUsd) {
          budgetStopped = true;
          return;
        }

        inFlight += 1;
        try {
          const row = await this.runAttemptWithRetries(spec, work);
          if (row !== null) {
            this.deps.sink.recordAttempt(row);
            completedAttempts += 1;
            spentUsd += row.costUsd + row.graderCostUsd;
            graderCostUsd += row.graderCostUsd;
            if (row.outcome === 'infra_error') infraErrors += 1;
          }
        } finally {
          inFlight -= 1;
        }
      },
      poolOpts,
    );

    if (budgetStopped && completedAttempts < spec.attempts.length) {
      budgetStopped = true;
    }

    const infraErrorRate = completedAttempts > 0 ? infraErrors / completedAttempts : 0;
    let status: RunStatus = 'completed';
    if (budgetStopped) {
      status = 'budget_stopped';
    }
    const coverage = spec.plannedAttempts > 0 ? completedAttempts / spec.plannedAttempts : 0;
    if (
      (status === 'budget_stopped' && coverage < COVERAGE_THRESHOLD) ||
      infraErrorRate > INFRA_INVALID_RATE
    ) {
      status = 'invalid';
    }

    const summary: RunSummary = {
      runId: spec.runId,
      status,
      ...(budgetStopped ? { stopReason: 'budget_stopped' as const } : {}),
      plannedAttempts: spec.plannedAttempts,
      completedAttempts,
      spentUsd,
      graderCostUsd,
      infraErrorRate,
    };

    this.deps.sink.finishRun(spec.runId, {
      status,
      spentUsd,
      graderCostUsd,
      completedAttempts,
      infraErrorRate,
      finishedAt: this.deps.now(),
    });

    return summary;
  }

  private async runAttemptWithRetries(
    spec: ResolvedRunSpec,
    work: ResolvedAttempt,
  ): Promise<AttemptRow | null> {
    let infraRetries = 0;
    for (let tryIndex = 0; tryIndex <= MAX_INFRA_RETRIES; tryIndex++) {
      const row = await this.runAttemptOnce(spec, work);
      if (row.outcome !== 'infra_error') {
        return { ...row, infraRetries };
      }
      if (tryIndex < MAX_INFRA_RETRIES) {
        infraRetries += 1;
        const backoff = INFRA_BACKOFF_MS[tryIndex];
        if (backoff !== undefined) await sleep(backoff);
        continue;
      }
      return { ...row, infraRetries };
    }
    return null;
  }

  private async runAttemptOnce(spec: ResolvedRunSpec, work: ResolvedAttempt): Promise<AttemptRow> {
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

    const baseRunOpts = {
      sessionKey: `eval:${work.attemptId}`,
      personalityId: task.manifest.personality,
      roomAudience: 'private' as const,
      seed,
      abortSignal: attemptAbort.signal,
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
      home = await this.deps.prepareHome(work.attemptId, spec.personalitySnap, task);
      loopHandle = await this.deps.createLoop(home, task);

      await drainTurn(
        loopHandle.loop,
        task.manifest.input.prompt,
        baseRunOpts,
        collect,
        task.manifest.budget,
        attemptAbort,
      );

      const turns = task.manifest.input.turns ?? [];
      for (const turn of turns) {
        if (collect.outcome !== undefined) break;
        await drainTurn(
          loopHandle.loop,
          turn,
          baseRunOpts,
          collect,
          task.manifest.budget,
          attemptAbort,
        );
      }
      if (timedOut) {
        collect.outcome = 'timeout';
      } else if (collect.outcome === undefined && attemptAbort.signal.aborted) {
        collect.outcome = 'budget_exceeded';
      }
    } catch (err) {
      this.deps.onError?.(err);
      if (collect.outcome === undefined) {
        collect.outcome = 'agent_error';
      }
    } finally {
      clearTimeout(timeoutId);
      if (loopHandle) {
        await loopHandle.dispose();
        loopHandle = undefined;
      }
    }

    const checkerMount = join(home?.root ?? join(spec.runDir, work.attemptId), 'checker');
    const workspace = home?.workspace ?? join(spec.runDir, work.attemptId, 'workspace');
    const checkerSrc = join(task.dir, 'checker');
    if (home) {
      await copyTree(spec.storage, checkerSrc, checkerMount);
    }

    let checkerResult: CheckerResult = {
      pass: false,
      score: 0,
      detail: 'checker did not run',
      graderCostUsd: 0,
      infra: false,
    };

    if (collect.outcome === undefined) {
      try {
        const toolCalls = toolCallsFromEvents(collect.events);
        checkerResult = await this.deps.checker(task.manifest.checker, {
          workspaceDir: workspace,
          checkerDir: checkerMount,
          finalText: collect.text,
          toolCalls,
          sandbox: spec.sandbox,
          agentModel: spec.agentModel,
          image: task.manifest.env.image,
          signal: attemptAbort.signal,
        });
      } catch (err) {
        this.deps.onError?.(err);
        checkerResult = {
          pass: false,
          score: 0,
          detail: err instanceof Error ? err.message : String(err),
          graderCostUsd: 0,
          infra: true,
        };
      }
    }

    if (home) {
      await home.dispose();
      home = undefined;
    }

    let outcome: AttemptOutcome;
    if (
      collect.outcome === 'budget_exceeded' ||
      collect.outcome === 'timeout' ||
      collect.outcome === 'agent_error'
    ) {
      outcome = collect.outcome;
    } else if (checkerResult.infra) {
      outcome = 'infra_error';
    } else if (checkerResult.pass) {
      outcome = 'pass';
    } else {
      outcome = 'fail';
    }

    const usage = collect.usage ?? { input_tokens: 0, output_tokens: 0, estimated_cost_usd: 0 };

    return {
      attemptId: work.attemptId,
      runId: spec.runId,
      suiteId: work.suiteId,
      taskId: task.manifest.id,
      split: task.split,
      attempt: work.attempt,
      outcome,
      score: checkerResult.score,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      costUsd: usage.estimated_cost_usd,
      graderCostUsd: checkerResult.graderCostUsd,
      latencyMs: Math.max(0, this.deps.now() - started),
      toolCalls: collect.toolCalls,
      infraRetries: 0,
      escalations: collect.escalations,
      seed,
      checkerDetail: checkerResult.detail,
      finalText: collect.text,
      createdAt: this.deps.now(),
    };
  }
}
