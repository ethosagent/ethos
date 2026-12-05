import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { EthosError } from '@ethosagent/types';
import type { VerifierMetrics } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { type GoalsCommandDeps, runGoalsCommand } from '../commands/goals';
import { createGoalsLoader, type GoalsLoaderDeps } from '../commands/goals-loader';
import { formatMetrics } from '../lib/goal-metrics-cli';

// Task F2: `ethos goals metrics [--since <days>] [--json]`, the same numbers the web strip shows.

const METRICS: VerifierMetrics = {
  window: { since: '2026-03-01T00:00:00.000Z', until: '2026-03-31T00:00:00.000Z' },
  completed: 4,
  completedByLevel: {
    verified: 2,
    verified_host: 0,
    human: 0,
    unverified: 1,
    legacy: 0,
    pre_verifier: 1,
  },
  falseDone: 1,
  falseDoneRate: 0.25,
  falseDoneRateByLevel: { verified: 0.5, unverified: 0 },
  goalsWithExecutableCheck: 3,
  eligibleGoals: 4,
  executableCheckShare: 0.75,
  reviewMinutes: { count: 2, p50: 2, p90: 10 },
  approvalMinutes: { count: 0, p50: null, p90: null },
  contestedRate: 0.1,
  weakSpecShare: 0.5,
  testInfraFlagRate: 0,
  lockViolations: 0,
  verifySpendUsd: 1.5,
};

type MetricsFn = NonNullable<GoalsCommandDeps['metrics']>;

function deps(metrics?: MetricsFn) {
  const lines: string[] = [];
  return {
    lines,
    d: {
      store: {} as never,
      review: {} as never,
      dockerAvailable: async () => false,
      ...(metrics ? { metrics } : {}),
      out: (l: string) => lines.push(l),
      err: (l: string) => lines.push(l),
    },
  };
}

describe('ethos goals metrics', () => {
  it('asks for --since days ending now and prints every number', async () => {
    const metrics = vi.fn<MetricsFn>(async () => METRICS);
    const { d, lines } = deps(metrics);
    const before = Date.now();
    expect(await runGoalsCommand(['metrics', '--since', '7'], d)).toBe(0);
    const w = metrics.mock.calls[0]?.[0] ?? { since: 0, until: 0 };
    expect(w.until).toBeGreaterThanOrEqual(before);
    expect(w.until - w.since).toBe(7 * 86_400_000);
    const text = lines.join('\n');
    expect(text).toContain('False done: 1 of 4 (25.0%)');
    expect(text).toContain('verified 50.0%');
    expect(text).toContain('Goals with an executable check: 3 of 4 (75.0%)');
    expect(text).toContain('Review minutes: p50 2, p90 10 (2 reviews)');
    expect(text).toContain('Approval minutes: none');
    expect(text).toContain('Verify spend: $1.50');
  });

  it('defaults to 30 days and --json prints the metrics object unchanged', async () => {
    const metrics = vi.fn<MetricsFn>(async () => METRICS);
    const { d, lines } = deps(metrics);
    await runGoalsCommand(['metrics', '--json'], d);
    const w = metrics.mock.calls[0]?.[0] ?? { since: 0, until: 0 };
    expect(w.until - w.since).toBe(30 * 86_400_000);
    expect(JSON.parse(lines.join('\n'))).toEqual({ ok: true, metrics: METRICS });
  });

  it('rejects a bad --since and a host without metrics with EthosError', async () => {
    const { d } = deps(vi.fn<MetricsFn>(async () => METRICS));
    await expect(runGoalsCommand(['metrics', '--since', '0'], d)).rejects.toBeInstanceOf(
      EthosError,
    );
    await expect(runGoalsCommand(['metrics', '--since', 'x'], d)).rejects.toBeInstanceOf(
      EthosError,
    );
    await expect(runGoalsCommand(['metrics'], deps().d)).rejects.toMatchObject({
      code: 'NOT_CONFIGURED',
    });
  });

  it('prints every field on its own line, in the wording of the web strip (pinned on both sides)', () => {
    const distinct: VerifierMetrics = {
      ...METRICS,
      completed: 40,
      completedByLevel: {
        verified: 12,
        verified_host: 3,
        human: 5,
        unverified: 8,
        legacy: 0,
        pre_verifier: 12,
      },
      falseDone: 6,
      falseDoneRate: 0.15,
      falseDoneRateByLevel: { verified: 0.25, human: 0.2 },
      goalsWithExecutableCheck: 21,
      eligibleGoals: 33,
      executableCheckShare: 0.7,
      reviewMinutes: { count: 7, p50: 3.5, p90: 12 },
      approvalMinutes: { count: 1, p50: 2, p90: 2 },
      contestedRate: 0.07,
      weakSpecShare: 0.31,
      testInfraFlagRate: 0.12,
      lockViolations: 9,
      verifySpendUsd: 4.56,
    };
    expect(formatMetrics(distinct).slice(1)).toEqual([
      'Completed: 40 (verified 12, verified_host 3, human 5, unverified 8, pre_verifier 12)',
      'False done: 6 of 40 (15.0%); by level: verified 25.0%, human 20.0%',
      'Goals with an executable check: 21 of 33 (70.0%)',
      'Review minutes: p50 3.5, p90 12 (7 reviews)',
      'Approval minutes: p50 2, p90 2 (1 approval)',
      'Contested: 7.0%',
      'Weak specs: 31.0%',
      'Test-infra flagged: 12.0%',
      'Lock violations: 9',
      'Verify spend: $4.56',
    ]);
  });

  it('accepts the whole --since range 1..3650 and nothing past it', async () => {
    const metrics = vi.fn<MetricsFn>(async () => METRICS);
    const { d } = deps(metrics);
    expect(await runGoalsCommand(['metrics', '--since', '3650'], d)).toBe(0);
    expect(await runGoalsCommand(['metrics', '--since', '1'], d)).toBe(0);
    await expect(runGoalsCommand(['metrics', '--since', '3651'], d)).rejects.toBeInstanceOf(
      EthosError,
    );
  });

  it('the loader hands the runtime metrics to the command, mode off included (P29)', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const metrics = vi.fn<MetricsFn>(async () => METRICS);
    const runtime = {
      goals: { store, metrics, history: { review: {}, verification: {}, evidence: {} } },
      dispose: vi.fn(async () => {}),
      drain: vi.fn(async () => {}),
      loop: {},
    };
    const lines: string[] = [];
    const loader = createGoalsLoader({
      loadConfig: async () => ({}) as never,
      createLoop: (async () => runtime) as unknown as GoalsLoaderDeps['createLoop'],
      gate: () => () => {},
      release: async () => {},
      out: (l) => lines.push(l),
      err: (l) => lines.push(l),
    });
    const loaded = await loader.load();
    expect(await runGoalsCommand(['metrics'], loaded as never)).toBe(0);
    expect(metrics).toHaveBeenCalledTimes(1);
  });
});
