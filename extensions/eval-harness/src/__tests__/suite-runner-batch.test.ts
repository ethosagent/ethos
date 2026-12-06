// Deferred batch grading (plan 02b D7): the runner collects an artefact per
// attempt, grades the batch once after the pool, records graded rows through
// the sink before `finishRun`, and counts them in status math.

import { runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop, RunOptions } from '@ethosagent/core';
import { describe, expect, it } from 'vitest';
import type { CheckerResult } from '../checkers';
import type { LoadedTask } from '../suite/loader';
import { type EvalResultSink, type ResolvedAttempt, SuiteRunner } from '../suite-runner';
import { type BatchGrader, NOT_GRADED_CANCELLED, type PendingGrade } from '../suite-runner-batch';
import { baseSpec, loadedTask } from './suite-runner-fixtures';

const PASS: CheckerResult = {
  pass: true,
  score: 1,
  detail: 'resolved',
  graderCostUsd: 0,
  infra: false,
};
const FAIL: CheckerResult = {
  pass: false,
  score: 0,
  detail: 'unresolved',
  graderCostUsd: 0,
  infra: false,
};
const INFRA: CheckerResult = {
  pass: false,
  score: 0,
  detail: 'harness down',
  graderCostUsd: 0,
  infra: true,
};

function publicTask(slug: string, timeoutSec = 600): LoadedTask {
  const base = loadedTask({
    id: `engineer/swebench/${slug}`,
    category: 'swebench',
    checker: { kind: 'external' },
    source: { kind: 'public' },
  });
  return {
    ...base,
    split: 'heldout',
    manifest: { ...base.manifest, env: { ...base.manifest.env, timeoutSec } },
  };
}

function work(slug: string, task = publicTask(slug)): ResolvedAttempt {
  return { attemptId: slug, task, suiteId: 'swebench-verified', attempt: 1 };
}

/** A loop that charges `cost` and finishes; with `hang`, it waits for the abort signal. */
function loopOf(cost: number, opts: { hang?: boolean; onRun?: () => void } = {}): AgentLoop {
  return {
    run: async function* (_p: string, ro?: RunOptions): AsyncGenerator<AgentEvent> {
      opts.onRun?.();
      yield { type: 'usage', inputTokens: 1, outputTokens: 1, estimatedCostUsd: cost };
      if (opts.hang) {
        await new Promise<void>((resolve) => {
          if (ro?.abortSignal?.aborted) resolve();
          ro?.abortSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new DOMException('Aborted', 'AbortError');
      }
      yield { type: 'done', text: 'patched', turnCount: 1 };
    },
  } as unknown as AgentLoop;
}

interface Harness {
  timeline: string[];
  grades: PendingGrade[][];
  started: string[];
  finish: () => Parameters<EvalResultSink['finishRun']>[1] | null;
  rows: Parameters<EvalResultSink['recordAttempt']>[0][];
  runner: SuiteRunner;
}

function harness(opts: {
  grade: (items: PendingGrade[], call: number) => Map<string, CheckerResult>;
  loop?: (attemptId: string) => AgentLoop;
}): Harness {
  const timeline: string[] = [];
  const grades: PendingGrade[][] = [];
  const started: string[] = [];
  const rows: Harness['rows'] = [];
  let finish: Parameters<EvalResultSink['finishRun']>[1] | null = null;
  const sink: EvalResultSink = {
    startRun: () => {},
    recordAttempt: (row) => {
      rows.push(row);
      timeline.push(`record:${row.attemptId}:${row.outcome}`);
    },
    finishRun: (_id, fin) => {
      finish = fin;
      timeline.push('finish');
    },
  };
  const batchGrader: BatchGrader = {
    handles: (task) => task.manifest.checker.kind === 'external',
    collect: async (task) => ({
      artefact: `patch-for-${task.manifest.id}`,
      ...(task.manifest.id.endsWith('/noted') ? { note: 'diffed against HEAD' } : {}),
    }),
    grade: async (items) => {
      grades.push(items);
      timeline.push(`grade:${items.map((i) => i.row.attemptId).join(',')}`);
      return opts.grade(items, grades.length);
    },
  };
  const runner = new SuiteRunner({
    pool: runPool,
    sink,
    now: () => 0,
    prepareHome: async (attemptId) => {
      started.push(attemptId);
      return {
        root: `/h/${attemptId}`,
        workspace: `/h/${attemptId}/ws`,
        personalityHash: 'h1',
        dispose: async () => {},
      };
    },
    createLoop: async (home) => ({
      loop: (opts.loop ?? (() => loopOf(0.1)))(home.root.slice(3)),
      dispose: async () => {},
    }),
    checker: async () => {
      throw new Error('the per-attempt checker must not run for a batch-graded task');
    },
    batchGrader,
  });
  return { timeline, grades, started, finish: () => finish, rows, runner };
}

const byId = (items: PendingGrade[], f: (id: string) => CheckerResult) =>
  new Map(items.map((i) => [i.row.attemptId, f(i.row.attemptId)]));

describe('SuiteRunner deferred batch grading (D7)', () => {
  it('grades once after the pool and records graded rows before finishRun', async () => {
    const h = harness({ grade: (items) => byId(items, (id) => (id === 'a1' ? PASS : FAIL)) });
    const result = await h.runner.run(
      baseSpec([work('a1'), work('a2')], { concurrency: 1, attemptOrder: 'listed' }),
    );
    expect(h.timeline).toEqual(['grade:a1,a2', 'record:a1:pass', 'record:a2:fail', 'finish']);
    expect(h.grades[0]?.map((i) => i.artefact)).toEqual([
      'patch-for-engineer/swebench/a1',
      'patch-for-engineer/swebench/a2',
    ]);
    expect(h.rows.map((r) => [r.score, r.checkerDetail, r.costUsd])).toEqual([
      [1, 'resolved', 0.1],
      [0, 'unresolved', 0.1],
    ]);
    expect(result).toMatchObject({ status: 'completed', completedAttempts: 2, infraErrorRate: 0 });
    expect(h.finish()?.completedAttempts).toBe(2);
  });

  it('re-grades an infra id once, then records it infra_error', async () => {
    const h = harness({
      grade: (items, call) =>
        byId(items, (id) => (id === 'a1' ? INFRA : call === 1 ? INFRA : PASS)),
    });
    await h.runner.run(baseSpec([work('a1'), work('a2'), work('a3')], { attemptOrder: 'listed' }));
    expect(h.grades.map((g) => g.map((i) => i.row.attemptId).sort())).toEqual([
      ['a1', 'a2', 'a3'],
      ['a1', 'a2', 'a3'],
    ]);
    const outcomes = Object.fromEntries(h.rows.map((r) => [r.attemptId, r.outcome]));
    expect(outcomes).toEqual({ a1: 'infra_error', a2: 'pass', a3: 'pass' });
    expect(h.rows.find((r) => r.attemptId === 'a1')?.checkerDetail).toBe('harness down');
  });

  it('harness infra for every id makes the run invalid (infra rate above 5%)', async () => {
    const h = harness({ grade: (items) => byId(items, () => INFRA) });
    const result = await h.runner.run(baseSpec([work('a1'), work('a2')]));
    expect(h.grades).toHaveLength(2);
    expect(result.status).toBe('invalid');
    expect(result.infraErrorRate).toBe(1);
    expect(h.finish()).toMatchObject({
      status: 'invalid',
      infraErrorRate: 1,
      completedAttempts: 2,
    });
  });

  it('a budget stop ends admissions and still grades the finished attempts', async () => {
    const h = harness({ grade: (items) => byId(items, () => PASS), loop: () => loopOf(0.6) });
    const result = await h.runner.run(
      baseSpec([work('a1'), work('a2'), work('a3')], {
        concurrency: 1,
        attemptOrder: 'listed',
        budgetUsd: 1,
        p90CostPerTask: 0.5,
        plannedAttempts: 3,
      }),
    );
    expect(h.started).toEqual(['a1']);
    expect(h.grades.map((g) => g.map((i) => i.row.attemptId))).toEqual([['a1']]);
    expect(h.rows.map((r) => [r.attemptId, r.outcome])).toEqual([['a1', 'pass']]);
    expect(result.stopReason).toBe('budget_stopped');
  });

  it('counts a pending attempt’s spend in the gate before grading', async () => {
    // a1 is pending (not yet recorded) when a2 asks the gate: 0.6 spent + 0.5 reserved > 1.
    let spentAtGrade = -1;
    const h = harness({
      grade: (items) => {
        spentAtGrade = h.started.length;
        return byId(items, () => PASS);
      },
      loop: () => loopOf(0.6),
    });
    const result = await h.runner.run(
      baseSpec([work('a1'), work('a2')], {
        concurrency: 1,
        attemptOrder: 'listed',
        budgetUsd: 1,
        p90CostPerTask: 0.5,
      }),
    );
    expect(h.rows).toHaveLength(1);
    expect(spentAtGrade).toBe(1);
    expect(result.spentUsd).toBeCloseTo(0.6, 12);
    expect(h.finish()?.spentUsd).toBeCloseTo(0.6, 12);
  });

  it('a caller abort records pending as infra_error "not graded: run cancelled" and never grades', async () => {
    const ctrl = new AbortController();
    const h = harness({
      grade: () => {
        throw new Error('grade must not run after a cancel');
      },
      loop: (id) =>
        id === 'a2' ? loopOf(0.1, { hang: true, onRun: () => ctrl.abort() }) : loopOf(0.1),
    });
    const result = await h.runner.run(
      baseSpec([work('a1'), work('a2')], { concurrency: 1, attemptOrder: 'listed' }),
      ctrl.signal,
    );
    expect(NOT_GRADED_CANCELLED).toBe('not graded: run cancelled');
    expect(h.grades).toHaveLength(0);
    expect(h.rows.map((r) => [r.attemptId, r.outcome, r.checkerDetail, r.costUsd])).toEqual([
      ['a1', 'infra_error', 'not graded: run cancelled', 0.1],
    ]);
    expect(result.status).toBe('failed');
  });

  it('an abort during grading records the harness infra as "not graded: run cancelled", keeping verdicts', async () => {
    const ctrl = new AbortController();
    const h = harness({
      grade: (items) => {
        ctrl.abort();
        return byId(items, (id) => (id === 'a1' ? PASS : INFRA));
      },
    });
    await h.runner.run(
      baseSpec([work('a1'), work('a2'), work('a3')], { attemptOrder: 'listed' }),
      ctrl.signal,
    );
    expect(h.grades).toHaveLength(1);
    expect(h.rows.map((r) => [r.attemptId, r.outcome, r.checkerDetail])).toEqual([
      ['a1', 'pass', 'resolved'],
      ['a2', 'infra_error', NOT_GRADED_CANCELLED],
      ['a3', 'infra_error', NOT_GRADED_CANCELLED],
    ]);
  });

  it('a grade that throws on an abort records "not graded: run cancelled", not a harness failure', async () => {
    const ctrl = new AbortController();
    const h = harness({
      grade: () => {
        ctrl.abort();
        throw new DOMException('Aborted', 'AbortError');
      },
    });
    await h.runner.run(baseSpec([work('a1')]), ctrl.signal);
    expect(h.rows.map((r) => [r.outcome, r.checkerDetail])).toEqual([
      ['infra_error', NOT_GRADED_CANCELLED],
    ]);
  });

  it('appends a collect note to the graded row’s detail', async () => {
    const h = harness({ grade: (items) => byId(items, () => FAIL) });
    await h.runner.run(baseSpec([work('noted')]));
    expect(h.rows[0]?.checkerDetail).toBe('unresolved (diffed against HEAD)');
  });

  it('records a timeout attempt at once and never grades it', async () => {
    const h = harness({
      grade: (items) => byId(items, () => PASS),
      loop: (id) => (id === 'slow' ? loopOf(0.1, { hang: true }) : loopOf(0.1)),
    });
    await h.runner.run(
      baseSpec([work('slow', publicTask('slow', 0.02)), work('a2')], {
        concurrency: 1,
        attemptOrder: 'listed',
      }),
    );
    expect(h.timeline).toEqual(['record:slow:timeout', 'grade:a2', 'record:a2:pass', 'finish']);
  });
});
