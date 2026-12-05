import { describe, expect, it } from 'vitest';
import { type ScoredAttempt, scoreSuite, suiteHealth, suiteStatus } from '../score';
import { clusteredBootstrap, passAtK, passHatK, wilson } from '../stats';

const META = { fingerprintKey: 'fp-demo', status: 'valid' as const };

function attempt(
  taskId: string,
  outcome: ScoredAttempt['outcome'],
  extra: Partial<ScoredAttempt> = {},
): ScoredAttempt {
  return {
    taskId,
    outcome,
    costUsd: 0,
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    ...extra,
  };
}

describe('scoreSuite (D9), one attempt per task: Wilson', () => {
  const attempts: ScoredAttempt[] = [
    attempt('a', 'pass', { costUsd: 0.1, latencyMs: 100, inputTokens: 10, outputTokens: 5 }),
    attempt('b', 'fail', { costUsd: 0.2, latencyMs: 200, inputTokens: 20, outputTokens: 5 }),
    attempt('c', 'pass', { costUsd: 0.3, latencyMs: 300, inputTokens: 30, outputTokens: 5 }),
    // infra_error leaves the denominator and every per-attempt statistic (D10).
    attempt('d', 'infra_error', { costUsd: 9, latencyMs: 9000, inputTokens: 900 }),
  ];
  const score = scoreSuite('demo', 'train', attempts, 'seed', META);

  it('scores pass@1 as the mean over tasks of c/n, excluding infra_error', () => {
    expect(score.suiteId).toBe('demo');
    expect(score.fingerprintKey).toBe('fp-demo');
    expect(score.status).toBe('valid');
    expect(score.split).toBe('train');
    expect(score.tasks).toBe(3);
    expect(score.attempts).toBe(3);
    expect(score.pass1).toBeCloseTo(2 / 3, 12);
  });

  it('uses the Wilson interval over the tasks', () => {
    expect(score.ci95).toEqual(wilson(2, 3));
  });

  it('reports nearest-rank cost, latency and token percentiles', () => {
    expect(score.costMedianUsd).toBe(0.2);
    expect(score.costPerPassUsd).toBeCloseTo(0.6 / 2, 12);
    expect(score.latencyP50Ms).toBe(200);
    expect(score.latencyP90Ms).toBe(300);
    expect(score.tokensMedian).toBe(25);
  });

  it('omits pass@k and pass^k when no task has 2+ attempts', () => {
    expect(score.passAtK).toBeUndefined();
    expect(score.passHatK).toBeUndefined();
  });

  it('agent_error counts as a failure, not as infra', () => {
    const s = scoreSuite(
      'demo',
      'train',
      [attempt('a', 'pass'), attempt('b', 'agent_error')],
      's',
      META,
    );
    expect(s.tasks).toBe(2);
    expect(s.pass1).toBe(0.5);
  });
});

describe('scoreSuite (D9), repeated attempts: task-clustered bootstrap', () => {
  const attempts: ScoredAttempt[] = [
    attempt('a', 'pass'),
    attempt('a', 'pass'),
    attempt('b', 'pass'),
    attempt('b', 'fail'),
  ];

  it('uses the seeded clustered bootstrap, deterministically', () => {
    const first = scoreSuite('demo', 'all', attempts, 'run-seed', META);
    const second = scoreSuite('demo', 'all', attempts, 'run-seed', META);
    expect(first.pass1).toBe(0.75);
    expect(first.ci95).toEqual(
      clusteredBootstrap(
        [
          { c: 2, n: 2 },
          { c: 1, n: 2 },
        ],
        { resamples: 10_000, seed: 'run-seed' },
      ),
    );
    expect(second.ci95).toEqual(first.ci95);
    expect(first.ci95[0]).toBeGreaterThanOrEqual(0.5);
    expect(first.ci95[1]).toBeLessThanOrEqual(1);
  });

  it('reports pass@k and pass^k for every k every task reaches', () => {
    const s = scoreSuite('demo', 'all', attempts, 'run-seed', META);
    expect(s.passAtK).toEqual({
      1: (passAtK(2, 2, 1) + passAtK(2, 1, 1)) / 2,
      2: (passAtK(2, 2, 2) + passAtK(2, 1, 2)) / 2,
    });
    expect(s.passHatK).toEqual({
      1: (passHatK(2, 2, 1) + passHatK(2, 1, 1)) / 2,
      2: (passHatK(2, 2, 2) + passHatK(2, 1, 2)) / 2,
    });
    expect(s.passHatK?.[2]).toBe(0.5);
  });
});

describe('scoreSuite with nothing scored', () => {
  it('reports zero tasks and the widest interval instead of NaN', () => {
    const s = scoreSuite('demo', 'heldout', [attempt('a', 'infra_error')], 's', META);
    expect(s.tasks).toBe(0);
    expect(s.attempts).toBe(0);
    expect(s.pass1).toBe(0);
    expect(s.ci95).toEqual([0, 1]);
    expect(s.costPerPassUsd).toBeNull();
    expect(JSON.parse(JSON.stringify(s))).toEqual(s);
  });
});

describe('suiteStatus (R11: validity per suite, not per run)', () => {
  const ok = (n: number) => Array.from({ length: n }, () => ({ outcome: 'pass' as const }));

  it('is valid inside a run another suite made invalid', () => {
    expect(suiteStatus({ runStatus: 'invalid', plannedAttempts: 20, attempts: ok(20) })).toBe(
      'valid',
    );
  });

  it('is invalid above 5% infra errors in this suite', () => {
    const attempts = [
      ...ok(18),
      { outcome: 'infra_error' as const },
      { outcome: 'infra_error' as const },
    ];
    expect(suiteStatus({ runStatus: 'completed', plannedAttempts: 20, attempts })).toBe('invalid');
    const one = [...ok(19), { outcome: 'infra_error' as const }];
    expect(suiteStatus({ runStatus: 'completed', plannedAttempts: 20, attempts: one })).toBe(
      'valid',
    );
  });

  it("is invalid below 80% of this suite's planned attempts", () => {
    expect(suiteStatus({ runStatus: 'budget_stopped', plannedAttempts: 10, attempts: ok(7) })).toBe(
      'invalid',
    );
    expect(suiteStatus({ runStatus: 'budget_stopped', plannedAttempts: 10, attempts: ok(8) })).toBe(
      'valid',
    );
  });

  it('is invalid in a failed run or with no attempt', () => {
    expect(suiteStatus({ runStatus: 'failed', plannedAttempts: 1, attempts: ok(1) })).toBe(
      'invalid',
    );
    expect(suiteStatus({ runStatus: 'completed', plannedAttempts: 0, attempts: [] })).toBe(
      'invalid',
    );
  });
});

describe('suiteHealth (U6: why a suite is invalid)', () => {
  const ok = (n: number) => Array.from({ length: n }, () => ({ outcome: 'pass' as const }));

  it('is the infra share of the attempts and the share of planned attempts that ran', () => {
    const attempts = [
      ...ok(6),
      { outcome: 'infra_error' as const },
      { outcome: 'infra_error' as const },
    ];
    expect(suiteHealth({ plannedAttempts: 10, attempts })).toEqual({
      infraErrorRate: 0.25,
      coverage: 0.8,
    });
  });

  it('is zero for a suite with no attempt and caps coverage at 1', () => {
    expect(suiteHealth({ plannedAttempts: 4, attempts: [] })).toEqual({
      infraErrorRate: 0,
      coverage: 0,
    });
    expect(suiteHealth({ plannedAttempts: 0, attempts: ok(2) }).coverage).toBe(1);
  });
});
