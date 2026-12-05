// Seeds a real `evals.db` the way `runEvalSuite` records a finished run
// (start, attempts, finish with its summary), for the `evalSuite.*` tests.

import type { AttemptOutcome } from '@ethosagent/eval-harness';
import type { SQLiteEvalStore } from '@ethosagent/wiring';

export const SUITE = 'engineer';
export const HOUR = 3_600_000;
export const NOW = 1_000 * HOUR;

export function tasks(n: number, failing: number): Record<string, AttemptOutcome[]> {
  const out: Record<string, AttemptOutcome[]> = {};
  for (let i = 0; i < n; i++) out[`engineer/a/t${i}`] = [i < failing ? 'fail' : 'pass'];
  return out;
}

export function seedRun(
  store: SQLiteEvalStore,
  opts: {
    runId: string;
    trigger: 'cli' | 'nightly' | 'weekly' | 'api';
    startedAt: number;
    outcomes: Record<string, AttemptOutcome[]>;
    model?: string;
    /** The suite the attempts belong to; defaults to `SUITE`. */
    suiteId?: string;
  },
): void {
  const ids = Object.keys(opts.outcomes);
  const planned = Object.values(opts.outcomes).flat().length;
  const pass1 =
    ids.filter((id) => opts.outcomes[id]?.every((o) => o === 'pass')).length / ids.length;
  const model = opts.model ?? 'model-a';
  const suite = opts.suiteId ?? SUITE;
  store.startRun({
    runId: opts.runId,
    trigger: opts.trigger,
    plannedAttempts: planned,
    budgetUsd: 10,
    startedAt: opts.startedAt,
    specJson: '{}',
    fingerprintJson: JSON.stringify({ suites: { [suite]: { model, provider: 'anthropic' } } }),
    fingerprintKey: `run-key-${opts.runId}`,
  });
  let n = 0;
  for (const [taskId, outs] of Object.entries(opts.outcomes)) {
    outs.forEach((outcome, i) => {
      n += 1;
      store.recordAttempt({
        attemptId: `${opts.runId}--${n}`,
        runId: opts.runId,
        suiteId: suite,
        taskId,
        split: 'train',
        attempt: i + 1,
        outcome,
        score: outcome === 'pass' ? 1 : 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        graderCostUsd: 0,
        latencyMs: 0,
        toolCalls: 0,
        infraRetries: 0,
        escalations: 0,
        seed: 0,
        checkerDetail: '',
        createdAt: opts.startedAt,
      });
    });
  }
  const summary = {
    runId: opts.runId,
    status: 'completed',
    fingerprintKey: `run-key-${opts.runId}`,
    perSuite: [
      {
        suiteId: suite,
        split: 'all',
        fingerprintKey: `key-${model}`,
        status: 'valid',
        tasks: ids.length,
        attempts: planned,
        pass1,
        ci95: [Math.max(0, pass1 - 0.1), Math.min(1, pass1 + 0.1)],
        costMedianUsd: 0,
        costPerPassUsd: null,
        latencyP50Ms: 0,
        latencyP90Ms: 0,
        tokensMedian: 0,
        flakyTasks: 0,
        flakyTaskIds: [],
      },
    ],
    spentUsd: 0.5,
    infraErrorRate: 0,
  };
  store.finishRun(opts.runId, {
    status: 'completed',
    spentUsd: 0.5,
    graderCostUsd: 0,
    completedAttempts: planned,
    infraErrorRate: 0,
    finishedAt: opts.startedAt + 1,
    summaryJson: JSON.stringify(summary),
  });
}
