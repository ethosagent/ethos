import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcceptanceSpec } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { IMPLICIT_GOAL_CHECK, isConverged, judge } from '../judge';

function specWith(overrides?: Partial<AcceptanceSpec>): AcceptanceSpec {
  return { checks: [], rubric: [], threshold: 0.8, ...overrides };
}

describe('judge — command-backed checks', () => {
  it('passes when the command exits 0 and includes a stdout snippet in evidence', async () => {
    const execCommand = vi.fn().mockResolvedValue({ code: 0, stdout: 'all good\n', stderr: '' });
    const spec = specWith({
      checks: [{ id: 'c1', description: 'tests pass', command: 'run-tests' }],
    });

    const verdict = await judge({ output: '', spec }, { execCommand });

    expect(execCommand).toHaveBeenCalledWith('run-tests');
    const result = verdict.perCriterion[0];
    expect(result?.pass).toBe(true);
    expect(result?.evidence).toBe('command exited 0: all good');
    expect(result?.gap).toBeUndefined();
    expect(verdict.score).toBe(1);
  });

  it('fails when the command exits non-zero, with gap = description and stderr snippet', async () => {
    const execCommand = vi
      .fn()
      .mockResolvedValue({ code: 1, stdout: 'noise', stderr: 'boom: assertion failed\n' });
    const spec = specWith({
      checks: [{ id: 'c1', description: 'tests pass', command: 'run-tests' }],
    });

    const verdict = await judge({ output: '', spec }, { execCommand });

    const result = verdict.perCriterion[0];
    expect(result?.pass).toBe(false);
    expect(result?.evidence).toBe('command exited 1: boom: assertion failed');
    expect(result?.gap).toBe('tests pass');
    expect(verdict.score).toBe(0);
  });

  it('falls back to the stdout snippet when stderr is empty on failure', async () => {
    const execCommand = vi
      .fn()
      .mockResolvedValue({ code: 2, stdout: 'only stdout here', stderr: '' });
    const spec = specWith({
      checks: [{ id: 'c1', description: 'lint clean', command: 'run-lint' }],
    });

    const verdict = await judge({ output: '', spec }, { execCommand });

    expect(verdict.perCriterion[0]?.evidence).toBe('command exited 2: only stdout here');
  });

  it('treats a rejecting execCommand (timeout) as a failed check, not an unhandled rejection', async () => {
    const execCommand = vi.fn().mockRejectedValue(new Error('timed out after 30000ms'));
    const spec = specWith({
      checks: [{ id: 'c1', description: 'server responds', command: 'curl localhost' }],
    });

    const verdict = await judge({ output: '', spec }, { execCommand });

    const result = verdict.perCriterion[0];
    expect(result?.pass).toBe(false);
    expect(result?.evidence).toBe('command failed: timed out after 30000ms');
    expect(result?.gap).toBe('server responds');
    expect(verdict.score).toBe(0);
  });

  it('truncates evidence snippets to ~200 chars', async () => {
    const execCommand = vi.fn().mockResolvedValue({ code: 0, stdout: 'x'.repeat(500), stderr: '' });
    const spec = specWith({ checks: [{ id: 'c1', description: 'big output', command: 'noisy' }] });

    const verdict = await judge({ output: '', spec }, { execCommand });

    expect(verdict.perCriterion[0]?.evidence).toBe(`command exited 0: ${'x'.repeat(200)}`);
  });

  // S1 (plan openclaw-2026.9.6-gaps): the judge used to run a model-supplied
  // `command` through the host's `sh -c` with no gate. It no longer has a
  // shell of its own — without an injected executor (built in wiring from the
  // personality's resolved execution backend) a command check is refused.
  it('runs no command without an injected executor, and fails the check with a reason', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ethos-judge-'));
    try {
      const sentinel = join(dir, 'ran');
      const spec = specWith({
        checks: [{ id: 'c', description: 'writes a file', command: `touch '${sentinel}'` }],
      });
      const verdict = await judge({ output: '', spec });
      expect(existsSync(sentinel)).toBe(false);
      const result = verdict.perCriterion[0];
      expect(result?.pass).toBe(false);
      expect(result?.evidence).toMatch(/no execution backend/);
      expect(verdict.score).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('judge — substring checks (no command)', () => {
  it('passes when the output contains the description, without invoking execCommand', async () => {
    const execCommand = vi.fn();
    const spec = specWith({ checks: [{ id: 'c1', description: 'Deploy Complete' }] });

    const verdict = await judge(
      { output: 'the deploy complete message appeared', spec },
      { execCommand },
    );

    expect(execCommand).not.toHaveBeenCalled();
    const result = verdict.perCriterion[0];
    expect(result?.pass).toBe(true);
    expect(result?.evidence).toBe('check passed: Deploy Complete');
  });

  it('fails when the output does not contain the description', async () => {
    const spec = specWith({ checks: [{ id: 'c1', description: 'deploy complete' }] });

    const verdict = await judge({ output: 'nothing happened', spec });

    const result = verdict.perCriterion[0];
    expect(result?.pass).toBe(false);
    expect(result?.evidence).toBe('check failed: deploy complete');
    expect(result?.gap).toBe('deploy complete');
    expect(result?.method).toBe('substring');
    expect(verdict.score).toBe(0);
  });
});

describe('judge — injected judgeCheck for command-less checks', () => {
  const csvCheck = { id: 'c1', description: 'All CSV symbols are in the database' };
  const spec = specWith({
    checks: [csvCheck, { id: 'cmd', description: 'tests pass', command: 'run-tests' }],
    threshold: 0,
  });

  it('asks the judge (not a substring match) and records method llm', async () => {
    const judgeCheck = vi.fn().mockResolvedValue({ pass: true, evidence: '3169/3169 rows' });
    const execCommand = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' });

    const verdict = await judge(
      { output: 'inserted 3169 symbols', spec, goalText: 'Load the CSV' },
      { judgeCheck, execCommand },
    );

    expect(judgeCheck).toHaveBeenCalledTimes(1);
    expect(judgeCheck).toHaveBeenCalledWith({
      check: { id: 'c1', description: 'All CSV symbols are in the database' },
      goalText: 'Load the CSV',
      output: 'inserted 3169 symbols',
    });
    // Command checks stay commands — the judge never sees them.
    expect(execCommand).toHaveBeenCalledWith('run-tests');
    const c1 = verdict.perCriterion.find((c) => c.id === 'c1');
    expect(c1).toEqual({ id: 'c1', pass: true, evidence: '3169/3169 rows', method: 'llm' });
    expect(verdict.perCriterion.find((c) => c.id === 'cmd')?.method).toBe('command');
    expect(isConverged(verdict, spec.threshold)).toBe(true);
  });

  it('records a not-met verdict with the description as the gap', async () => {
    const judgeCheck = vi.fn().mockResolvedValue({ pass: false, evidence: 'only a plan' });
    const verdict = await judge(
      {
        output: 'I will load them',
        spec: specWith({ checks: [csvCheck] }),
      },
      { judgeCheck },
    );
    expect(verdict.perCriterion[0]).toEqual({
      id: 'c1',
      pass: false,
      evidence: 'only a plan',
      gap: 'All CSV symbols are in the database',
      method: 'llm',
    });
    expect(verdict.score).toBe(0);
  });

  it('fails closed when the judge throws', async () => {
    const judgeCheck = vi.fn().mockRejectedValue(new Error('provider down'));
    const verdict = await judge(
      {
        output: 'All CSV symbols are in the database',
        spec: specWith({ checks: [csvCheck] }),
      },
      { judgeCheck },
    );
    const result = verdict.perCriterion[0];
    expect(result?.pass).toBe(false);
    expect(result?.evidence).toBe('judge unavailable: provider down');
    expect(result?.gap).toBe('All CSV symbols are in the database');
    expect(result?.method).toBe('llm');
  });
});

describe('judge — mixed spec scoring and convergence', () => {
  const mixedSpec = specWith({
    checks: [
      { id: 'cmd', description: 'tests pass', command: 'run-tests' },
      { id: 'sub', description: 'done' },
    ],
    rubric: [{ id: 'r1', description: 'quality', weight: 2 }],
    threshold: 0.4,
  });

  it('keeps rubric score math unchanged when all checks pass', async () => {
    const execCommand = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const judgeCheck = vi.fn().mockResolvedValue({ pass: true, evidence: 'ok' });

    const verdict = await judge(
      { output: 'work is done', spec: mixedSpec },
      { execCommand, judgeCheck },
    );

    // Rubric r1 is judged met: 1 * weight 2 / total weight 2 = 1.
    expect(verdict.score).toBe(1);
    expect(verdict.perCriterion).toHaveLength(3);
    expect(isConverged(verdict, mixedSpec.threshold)).toBe(true);
  });

  it('zeroes the score and blocks convergence when the command check fails', async () => {
    const execCommand = vi.fn().mockResolvedValue({ code: 1, stdout: '', stderr: 'fail' });

    const verdict = await judge({ output: 'work is done', spec: mixedSpec }, { execCommand });

    expect(verdict.score).toBe(0);
    expect(isConverged(verdict, mixedSpec.threshold)).toBe(false);
  });
});

describe('judge — rubric items', () => {
  const rubricSpec = (threshold: number) =>
    specWith({
      rubric: [
        { id: 'r1', description: 'clear prose', weight: 1 },
        { id: 'r2', description: 'cites sources', weight: 3 },
      ],
      threshold,
    });

  it('does not converge a rubric-only spec when the judge says not met', async () => {
    const spec = rubricSpec(0.5);
    const judgeCheck = vi.fn().mockResolvedValue({ pass: false, evidence: 'thin' });

    const verdict = await judge({ output: 'some output', spec, goalText: 'g' }, { judgeCheck });

    expect(verdict.score).toBe(0);
    expect(isConverged(verdict, spec.threshold)).toBe(false);
  });

  it('scores a met rubric item 1 with method llm, through the item description', async () => {
    const spec = specWith({
      rubric: [{ id: 'r1', description: 'clear prose', weight: 1 }],
      threshold: 0.5,
    });
    const judgeCheck = vi.fn().mockResolvedValue({ pass: true, evidence: 'reads well' });

    const verdict = await judge({ output: 'out', spec, goalText: 'g' }, { judgeCheck });

    expect(judgeCheck).toHaveBeenCalledWith({
      check: { id: 'r1', description: 'clear prose' },
      goalText: 'g',
      output: 'out',
    });
    expect(verdict.perCriterion[0]).toMatchObject({
      id: 'r1',
      score: 1,
      evidence: 'reads well',
      method: 'llm',
    });
    expect(verdict.score).toBe(1);
    expect(isConverged(verdict, spec.threshold)).toBe(true);
  });

  it('scores 0 with "no rubric judge wired" evidence when no judge is wired', async () => {
    const spec = rubricSpec(0.5);

    const verdict = await judge({ output: 'plenty of output', spec, goalText: 'g' });

    expect(verdict.score).toBe(0);
    for (const result of verdict.perCriterion) {
      expect(result.score).toBe(0);
      expect(result.evidence).toBe('no rubric judge wired');
    }
    expect(isConverged(verdict, spec.threshold)).toBe(false);
  });

  it('weights a mix of met and unmet items as weightedSum / totalWeight', async () => {
    const spec = rubricSpec(0.5);
    const judgeCheck = vi.fn(async ({ check }: { check: { id: string } }) => ({
      pass: check.id === 'r2',
      evidence: check.id,
    }));

    const verdict = await judge({ output: 'out', spec, goalText: 'g' }, { judgeCheck });

    // r1 unmet (0 * 1) + r2 met (1 * 3) = 3 / 4.
    expect(verdict.score).toBe(0.75);
    expect(verdict.perCriterion.find((c) => c.id === 'r1')?.gap).toBe('clear prose');
    expect(verdict.perCriterion.find((c) => c.id === 'r2')?.gap).toBeUndefined();
  });
});

describe('judge — empty spec', () => {
  // A spec with no checks and no rubric used to score 1 with every (zero)
  // check passed, so any output converged after one attempt.
  it('never converges without a judge, even when the output claims success', async () => {
    const spec = specWith();
    const verdict = await judge({
      output: 'Done. The goal as stated is fully achieved.',
      spec,
      goalText: 'register every stock',
    });

    expect(verdict.score).toBe(0);
    expect(verdict.perCriterion).toHaveLength(1);
    expect(verdict.perCriterion[0]).toMatchObject({
      id: IMPLICIT_GOAL_CHECK.id,
      pass: false,
      gap: IMPLICIT_GOAL_CHECK.description,
    });
    expect(isConverged(verdict, spec.threshold)).toBe(false);
  });

  it('judges the goal text as one implicit criterion and converges only when the judge passes', async () => {
    const spec = specWith();
    const judgeCheck = vi.fn().mockResolvedValue({ pass: true, evidence: 'all 3,169 rows' });

    const verdict = await judge(
      { output: 'report', spec, goalText: 'register every stock' },
      { judgeCheck },
    );

    expect(judgeCheck).toHaveBeenCalledWith({
      check: IMPLICIT_GOAL_CHECK,
      goalText: 'register every stock',
      output: 'report',
    });
    expect(verdict.perCriterion[0]).toMatchObject({ id: 'goal', pass: true, method: 'llm' });
    expect(verdict.score).toBe(1);
    expect(isConverged(verdict, spec.threshold)).toBe(true);
  });

  it('does not converge when the judge fails or throws', async () => {
    const spec = specWith();
    for (const judgeCheck of [
      vi.fn().mockResolvedValue({ pass: false, evidence: '30 of 3,169 rows' }),
      vi.fn().mockRejectedValue(new Error('provider down')),
    ]) {
      const verdict = await judge({ output: 'report', spec, goalText: 'g' }, { judgeCheck });
      expect(verdict.perCriterion[0]?.pass).toBe(false);
      expect(verdict.score).toBe(0);
      expect(isConverged(verdict, spec.threshold)).toBe(false);
    }
  });

  it('leaves a spec with checks untouched — no implicit criterion is added', async () => {
    const judgeCheck = vi.fn().mockResolvedValue({ pass: true, evidence: 'ok' });
    const spec = specWith({ checks: [{ id: 'c1', description: 'tests pass' }] });

    const verdict = await judge({ output: 'x', spec, goalText: 'g' }, { judgeCheck });

    expect(judgeCheck).toHaveBeenCalledTimes(1);
    expect(verdict.perCriterion.map((c) => c.id)).toEqual(['c1']);
    expect(isConverged(verdict, spec.threshold)).toBe(true);
  });
});
