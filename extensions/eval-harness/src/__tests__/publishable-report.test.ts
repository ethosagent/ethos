import { describe, expect, it } from 'vitest';
import { type PublishableAttempt, type PublishableRun, publishableReport } from '../report';
import { clusteredBootstrap, wilson } from '../stats';

function fullFingerprint(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ethosVersion: '1.0.0-test',
    provider: 'anthropic',
    model: 'claude-test',
    personalityId: 'engineer',
    personalityHash: 'phash',
    toolsetHash: 'thash',
    suiteVersion: '2026-01',
    taskSetHash: 'tshash',
    temperature: 0,
    seedPolicy: 'runSeed',
    images: { 'eval-node24': 'docker.io/ethosagent/eval-node24@sha256:' + 'a'.repeat(64) },
    adapterVersion: 'swebench-adapter@1',
    datasetRevision: 'verified-500',
    ...overrides,
  });
}

function validRun(overrides: Partial<PublishableRun> = {}): PublishableRun {
  return {
    status: 'completed',
    plannedAttempts: 2,
    specJson: JSON.stringify({ taskIds: ['engineer/a/one', 'engineer/a/two'] }),
    fingerprintJson: fullFingerprint(),
    ...overrides,
  };
}

function attempt(taskId: string, outcome: PublishableAttempt['outcome']): PublishableAttempt {
  return { taskId, outcome };
}

describe('publishableReport', () => {
  it('ok for a valid run with complete fingerprint and zero infra', () => {
    const attempts = [attempt('engineer/a/one', 'pass'), attempt('engineer/a/two', 'fail')];
    const result = publishableReport(validRun(), attempts);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report).toMatchObject({
      adapterVersion: 'swebench-adapter@1',
      datasetRevision: 'verified-500',
      model: 'claude-test',
      provider: 'anthropic',
      ethosVersion: '1.0.0-test',
      attempts: 2,
      pass1: 0.5,
      infraErrorRate: 0,
    });
    expect(result.report.ci95[0]).toBeLessThanOrEqual(result.report.pass1);
    expect(result.report.ci95[1]).toBeGreaterThanOrEqual(result.report.pass1);
  });

  it('refuses when status is not valid', () => {
    const result = publishableReport(validRun({ status: 'invalid' }), [
      attempt('engineer/a/one', 'pass'),
    ]);
    expect(result).toEqual({
      ok: false,
      cause: expect.stringContaining('run status is not valid'),
      action: expect.any(String),
    });
  });

  it('refuses when a planned task has no attempt', () => {
    const result = publishableReport(validRun({ plannedAttempts: 1 }), [
      attempt('engineer/a/one', 'pass'),
    ]);
    expect(result).toEqual({
      ok: false,
      cause: 'planned task "engineer/a/two" has no attempt',
      action: expect.any(String),
    });
  });

  it('honours taskIds when spec JSON has extra keys', () => {
    const result = publishableReport(
      validRun({
        plannedAttempts: 1,
        specJson: JSON.stringify({ taskIds: ['a', 'b'], suiteId: 'engineer' }),
      }),
      [attempt('a', 'pass')],
    );
    expect(result).toMatchObject({
      ok: false,
      cause: 'planned task "b" has no attempt',
    });
  });

  it('refuses infra 0.06 and allows 0.05', () => {
    const high = Array.from({ length: 50 }, (_, i) =>
      attempt(`engineer/a/t${i}`, i < 3 ? 'infra_error' : 'pass'),
    );
    const border = Array.from({ length: 20 }, (_, i) =>
      attempt(`engineer/a/t${i}`, i === 0 ? 'infra_error' : 'pass'),
    );
    const run = validRun({
      plannedAttempts: 50,
      specJson: JSON.stringify({
        taskIds: high.map((a) => a.taskId),
      }),
    });
    expect(publishableReport(run, high).ok).toBe(false);
    const runBorder = validRun({
      plannedAttempts: 20,
      specJson: JSON.stringify({ taskIds: border.map((a) => a.taskId) }),
    });
    expect(publishableReport(runBorder, border).ok).toBe(true);
  });

  it('refuses when fingerprint is missing model', () => {
    const fp = JSON.parse(fullFingerprint());
    delete fp.model;
    const result = publishableReport(validRun({ fingerprintJson: JSON.stringify(fp) }), [
      attempt('engineer/a/one', 'pass'),
      attempt('engineer/a/two', 'pass'),
    ]);
    expect(result).toMatchObject({
      ok: false,
      cause: 'run fingerprint is missing field "model"',
    });
  });

  it('refuses when fingerprint is missing adapterVersion', () => {
    const fp = JSON.parse(fullFingerprint());
    delete fp.adapterVersion;
    const result = publishableReport(validRun({ fingerprintJson: JSON.stringify(fp) }), [
      attempt('engineer/a/one', 'pass'),
      attempt('engineer/a/two', 'pass'),
    ]);
    expect(result).toMatchObject({
      ok: false,
      cause: 'run fingerprint is missing field "adapterVersion"',
    });
  });

  it('excludes infra_error attempts from the pass@1 denominator', () => {
    const tasks = Array.from({ length: 20 }, (_, i) => `engineer/a/t${i}`);
    const attempts = tasks.map((id, i) => attempt(id, i < 10 ? 'pass' : 'fail'));
    attempts.push(attempt('engineer/a/t0', 'infra_error'));
    const result = publishableReport(
      validRun({ plannedAttempts: 21, specJson: JSON.stringify({ taskIds: tasks }) }),
      attempts,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.pass1).toBeCloseTo(0.5);
    expect(result.report.ci95).toEqual(wilson(10, 20));
  });

  it('2 attempts per task: mean of per-task c/n with a seeded clustered bootstrap CI', () => {
    const run = validRun({
      plannedAttempts: 6,
      specJson: JSON.stringify({
        runSeed: 'seed-x',
        taskIds: ['engineer/a/one', 'engineer/a/two', 'engineer/a/three'],
      }),
    });
    const attempts = [
      attempt('engineer/a/one', 'pass'),
      attempt('engineer/a/one', 'pass'),
      attempt('engineer/a/two', 'pass'),
      attempt('engineer/a/two', 'fail'),
      attempt('engineer/a/three', 'fail'),
      attempt('engineer/a/three', 'agent_error'),
    ];
    const result = publishableReport(run, attempts);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.pass1).toBeCloseTo((1 + 0.5 + 0) / 3);
    const expected = clusteredBootstrap(
      [
        { c: 2, n: 2 },
        { c: 1, n: 2 },
        { c: 0, n: 2 },
      ],
      { resamples: 10_000, seed: 'seed-x' },
    );
    expect(result.report.ci95).toEqual(expected);
    expect(result.report.ci95).not.toEqual(wilson(3, 6));
    // Deterministic: the same run gives the same interval.
    const again = publishableReport(run, attempts);
    expect(again.ok && again.report.ci95).toEqual(result.report.ci95);
  });
});
