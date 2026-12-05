// plan 02 F5 (D20, U14): `ethos eval suite list|run`, `eval trend`, `eval
// compare`, and the Eval line of `ethos status` and the weekly digest. Driven
// with a stub `runEvalSuite` (no Docker, no provider) over a real `evals.db`
// in a temp dir, so "writes no alert row" is checked against the real table.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EthosConfig } from '@ethosagent/config';
import type { AttemptOutcome, RunSpec, RunSummary, SuiteScore } from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/wiring';
import type { EvalSuiteCliDeps } from '../commands/eval-suite';

export const SUITE = 'engineer';

export const HOUR = 3_600_000;

export const NOW = 1_000 * HOUR;

export let root: string;

export let store: SQLiteEvalStore;

export const config: EthosConfig = {
  provider: 'anthropic',
  model: 'model-a',
  apiKey: 'k',
  personality: 'engineer',
  evalSuite: { suites: [SUITE], maxConcurrency: 8, nightly: { budgetUsd: 5 } },
};

export function tasks(n: number, failing: number): Record<string, AttemptOutcome[]> {
  const out: Record<string, AttemptOutcome[]> = {};
  for (let i = 0; i < n; i++) out[`engineer/a/t${i}`] = [i < failing ? 'fail' : 'pass'];
  return out;
}

export function score(
  suiteId: string,
  outcomes: Record<string, AttemptOutcome[]>,
  status: 'valid' | 'invalid',
): SuiteScore {
  const ids = Object.keys(outcomes);
  const pass1 = ids.filter((id) => outcomes[id]?.every((o) => o === 'pass')).length / ids.length;
  return {
    suiteId,
    split: 'all',
    fingerprintKey: `key-${suiteId}`,
    status,
    tasks: ids.length,
    attempts: ids.length,
    pass1,
    ci95: [Math.max(0, pass1 - 0.1), Math.min(1, pass1 + 0.1)],
    costMedianUsd: 0,
    costPerPassUsd: null,
    latencyP50Ms: 0,
    latencyP90Ms: 0,
    tokensMedian: 0,
    flakyTasks: 0,
    flakyTaskIds: [],
  };
}

/** Records one finished run as `runEvalSuite` would (start, attempts, finish with summary). */
export function seedRun(opts: {
  runId: string;
  trigger: RunSpec['trigger'];
  startedAt: number;
  outcomes: Record<string, AttemptOutcome[]>;
  status?: 'valid' | 'invalid';
  model?: string;
}): RunSummary {
  const status = opts.status ?? 'valid';
  const planned = Object.values(opts.outcomes).flat().length;
  store.startRun({
    runId: opts.runId,
    trigger: opts.trigger,
    plannedAttempts: planned,
    budgetUsd: 10,
    startedAt: opts.startedAt,
    specJson: '{}',
    fingerprintJson: JSON.stringify({
      suites: { [SUITE]: { model: opts.model ?? 'model-a', provider: 'anthropic' } },
    }),
    fingerprintKey: `run-key-${opts.runId}`,
  });
  let n = 0;
  for (const [taskId, outs] of Object.entries(opts.outcomes)) {
    outs.forEach((outcome, i) => {
      n += 1;
      store.recordAttempt({
        attemptId: `${opts.runId}--${n}`,
        runId: opts.runId,
        suiteId: SUITE,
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
  const summary: RunSummary = {
    runId: opts.runId,
    status: status === 'valid' ? 'completed' : 'invalid',
    fingerprintKey: `run-key-${opts.runId}`,
    perSuite: [score(SUITE, opts.outcomes, status)],
    spentUsd: 0.5,
    infraErrorRate: status === 'valid' ? 0 : 0.2,
  };
  store.finishRun(opts.runId, {
    status: summary.status === 'completed' ? 'completed' : 'invalid',
    spentUsd: 0.5,
    graderCostUsd: 0,
    completedAttempts: planned,
    infraErrorRate: summary.infraErrorRate,
    finishedAt: opts.startedAt + 1,
    summaryJson: JSON.stringify(summary),
  });
  return summary;
}

export interface Harness {
  deps: EvalSuiteCliDeps;
  out: string[];
  specs: RunSpec[];
  versions: string[];
}

export function harness(
  onRun: (spec: RunSpec) => RunSummary = () =>
    seedRun({ runId: 'cli1', trigger: 'cli', startedAt: NOW, outcomes: tasks(10, 0) }),
  opts: { noDb?: boolean } = {},
): Harness {
  const out: string[] = [];
  const specs: RunSpec[] = [];
  const versions: string[] = [];
  return {
    out,
    specs,
    versions,
    deps: {
      runEvalSuite: async (_config, spec, runDeps) => {
        specs.push(spec);
        versions.push(runDeps.ethosVersion);
        return onRun(spec);
      },
      openReader: async () => (opts.noDb ? null : { ...readerOf(store), close: () => {} }),
      listSuites: async () => [
        {
          suiteId: 'engineer',
          source: 'builtin',
          personality: 'engineer',
          version: '1',
          tasks: { train: 12, heldout: 4 },
          personalityInstalled: true,
        },
        {
          suiteId: 'coach',
          source: 'builtin',
          personality: 'coach',
          version: '1',
          tasks: { train: 5, heldout: 2 },
          personalityInstalled: false,
        },
      ],
      ethosVersion: () => '7.7.7',
      write: (text) => {
        out.push(text);
      },
      now: () => NOW + 3 * HOUR,
    },
  };
}

/** The store's own methods, bound (the CLI closes what it opens; the test keeps it open). */
export function readerOf(s: SQLiteEvalStore) {
  return {
    run: s.run.bind(s),
    attempts: s.attempts.bind(s),
    recentRuns: s.recentRuns.bind(s),
    latestRun: s.latestRun.bind(s),
    taskStatus: s.taskStatus.bind(s),
    taskStatusesForSuite: s.taskStatusesForSuite.bind(s),
    alerts: s.alerts.bind(s),
    latestAlert: s.latestAlert.bind(s),
  };
}

export function alertCount(): number {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM eval_alerts').get();
  return typeof row === 'object' && row !== null && 'n' in row ? Number(row.n) : -1;
}

export function statusCount(): number {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM eval_task_status').get();
  return typeof row === 'object' && row !== null && 'n' in row ? Number(row.n) : -1;
}

export function json(h: Harness): Record<string, unknown> {
  return JSON.parse(h.out.join(''));
}

export function fixtureBeforeEach() {
  root = mkdtempSync(join(tmpdir(), 'eval-suite-cli-'));
  store = new SQLiteEvalStore(evalsDbPath(root));
}

export function fixtureAfterEach() {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
