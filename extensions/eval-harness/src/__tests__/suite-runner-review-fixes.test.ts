import { runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop } from '@ethosagent/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckerResult } from '../checkers';
import { type EvalResultSink, type ResolvedRunSpec, SuiteRunner } from '../suite-runner';
import { baseSpec, loadedTask, recordingSink } from './suite-runner-fixtures';

describe('SuiteRunner review fixes', () => {
  const okChecker = async (): Promise<CheckerResult> => ({
    pass: true,
    score: 1,
    detail: 'ok',
    graderCostUsd: 0,
    infra: false,
  });
  const home = async () => ({
    root: '/h',
    workspace: '/h/ws',
    personalityHash: 'h1',
    dispose: async () => {},
  });
  const one = (id = 'a1'): ResolvedRunSpec['attempts'][number] => ({
    attemptId: id,
    task: loadedTask(),
    suiteId: 'engineer',
    attempt: 1,
  });

  describe('provider error events', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    for (const code of ['llm_error', 'streaming_timeout', 'model_unresolved']) {
      it(`a ${code} error event is infra_error, skips the checker, and is retried`, async () => {
        const { sink, rows } = recordingSink();
        let runs = 0;
        const checker = vi.fn(okChecker);
        const loop: AgentLoop = {
          run: async function* () {
            runs += 1;
            yield { type: 'error', error: 'provider 503', code } satisfies AgentEvent;
            yield { type: 'done', text: '', turnCount: 0 } satisfies AgentEvent;
          },
        } as unknown as AgentLoop;
        const runner = new SuiteRunner({
          pool: runPool,
          sink,
          now: () => 0,
          prepareHome: home,
          createLoop: async () => ({ loop, dispose: async () => {} }),
          checker,
        });
        const runP = runner.run(baseSpec([one()]));
        await vi.runAllTimersAsync();
        await runP;
        expect(checker).not.toHaveBeenCalled();
        expect(runs).toBe(3);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.outcome).toBe('infra_error');
        expect(rows[0]?.infraRetries).toBe(2);
        expect(rows[0]?.checkerDetail).toContain('provider 503');
      });
    }

    it('a provider error then recovery on retry records the retried pass', async () => {
      const { sink, rows } = recordingSink();
      let runs = 0;
      const loop: AgentLoop = {
        run: async function* () {
          runs += 1;
          if (runs === 1) {
            yield { type: 'error', error: 'boom', code: 'llm_error' } satisfies AgentEvent;
          }
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const runP = runner.run(baseSpec([one()]));
      await vi.runAllTimersAsync();
      await runP;
      expect(rows[0]?.outcome).toBe('pass');
      expect(rows[0]?.infraRetries).toBe(1);
    });
  });

  describe('setup failures', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('a prepareHome throw is infra_error (retried), not agent_error', async () => {
      const { sink, rows } = recordingSink();
      let calls = 0;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: async () => {
          calls += 1;
          throw new Error('Cannot connect to the Docker daemon');
        },
        createLoop: async () => {
          throw new Error('unreachable');
        },
        checker: okChecker,
      });
      const runP = runner.run(baseSpec([one()]));
      await vi.runAllTimersAsync();
      await runP;
      expect(calls).toBe(3);
      expect(rows[0]?.outcome).toBe('infra_error');
      expect(rows[0]?.checkerDetail).toContain('Docker daemon');
    });

    it('a createLoop throw is infra_error', async () => {
      const { sink, rows } = recordingSink();
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => {
          throw new Error('image pull failed');
        },
        checker: okChecker,
      });
      const runP = runner.run(baseSpec([one()]));
      await vi.runAllTimersAsync();
      await runP;
      expect(rows[0]?.outcome).toBe('infra_error');
    });

    it('a loop that throws during the run stays agent_error', async () => {
      const { sink, rows } = recordingSink();
      const loop: AgentLoop = {
        // biome-ignore lint/correctness/useYield: throws before yielding on purpose
        run: async function* () {
          throw new Error('loop exploded');
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const runP = runner.run(baseSpec([one()]));
      await vi.runAllTimersAsync();
      await runP;
      expect(rows[0]?.outcome).toBe('agent_error');
      expect(rows[0]?.infraRetries).toBe(0);
    });
  });

  describe('drainTurn keeps an earlier outcome', () => {
    it('a throw after budget_exceeded stays budget_exceeded', async () => {
      const { sink, rows } = recordingSink();
      const loop: AgentLoop = {
        run: async function* () {
          yield {
            type: 'usage',
            inputTokens: 1,
            outputTokens: 1,
            estimatedCostUsd: 5,
          } satisfies AgentEvent;
          throw new Error('provider closed the stream');
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      await runner.run(baseSpec([one()]));
      expect(rows[0]?.outcome).toBe('budget_exceeded');
    });

    it('a caller cancel mid-run is not recorded as agent_error', async () => {
      const caller = new AbortController();
      const { sink, rows } = recordingSink();
      const loop: AgentLoop = {
        // biome-ignore lint/correctness/useYield: throws before yielding on purpose
        run: async function* () {
          caller.abort();
          throw new Error('socket hang up');
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const summary = await runner.run(baseSpec([one()]), caller.signal);
      expect(rows.filter((r) => r.outcome === 'agent_error')).toHaveLength(0);
      expect(rows.filter((r) => r.outcome === 'timeout')).toHaveLength(0);
      expect(summary.status).toBe('failed');
    });
  });

  describe('rubric judge', () => {
    it('passes spec.judge and the task resources into the checker context', async () => {
      const { sink } = recordingSink();
      const judge = {
        name: 'j',
        model: 'judge-model',
        maxContextTokens: 1,
        supportsCaching: false,
        supportsThinking: false,
        complete: async function* () {},
        countTokens: async () => 0,
      };
      const seen: Array<Record<string, unknown>> = [];
      const loop: AgentLoop = {
        run: async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: async (_spec, ctx) => {
          seen.push({ judge: ctx.judge, memoryMb: ctx.memoryMb, cpu: ctx.cpu });
          return okChecker();
        },
      });
      await runner.run(baseSpec([one()], { judge }));
      expect(seen[0]?.judge).toBe(judge);
      expect(seen[0]?.memoryMb).toBe(512);
      expect(seen[0]?.cpu).toBe(1);
    });
  });

  describe('dead store', () => {
    it('stops starting new attempts once recordAttempt fails, and still throws', async () => {
      let started = 0;
      const sink: EvalResultSink = {
        startRun: () => {},
        recordAttempt: () => {
          throw new Error('disk full');
        },
        finishRun: () => {},
      };
      const loop: AgentLoop = {
        run: async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: async () => {
          started += 1;
          return home();
        },
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const attempts = Array.from({ length: 6 }, (_, i) => ({
        attemptId: `a${i}`,
        task: loadedTask({ id: `engineer/bugfix/d${i}` }),
        suiteId: 'engineer',
        attempt: 1,
      }));
      await expect(
        runner.run(baseSpec(attempts, { concurrency: 1, attemptOrder: 'listed' })),
      ).rejects.toThrow('disk full');
      expect(started).toBe(1);
    });
  });

  describe('resume', () => {
    it('skips (taskId, attempt) pairs the sink already holds for this runId', async () => {
      const { sink, rows, getFinish } = recordingSink();
      const asked: string[] = [];
      sink.existingAttempts = (runId) => {
        asked.push(runId);
        return [{ taskId: 'engineer/bugfix/r0', attempt: 1 }];
      };
      const prepared: string[] = [];
      const loop: AgentLoop = {
        run: async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: async (attemptId) => {
          prepared.push(attemptId);
          return home();
        },
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      const attempts = [
        {
          attemptId: 'r0-1',
          task: loadedTask({ id: 'engineer/bugfix/r0' }),
          suiteId: 'engineer',
          attempt: 1,
        },
        {
          attemptId: 'r0-2',
          task: loadedTask({ id: 'engineer/bugfix/r0' }),
          suiteId: 'engineer',
          attempt: 2,
        },
        {
          attemptId: 'r1-1',
          task: loadedTask({ id: 'engineer/bugfix/r1' }),
          suiteId: 'engineer',
          attempt: 1,
        },
      ];
      const summary = await runner.run(baseSpec(attempts, { attemptOrder: 'listed' }));
      expect(asked).toEqual(['run-1']);
      expect(prepared.sort()).toEqual(['r0-2', 'r1-1']);
      expect(rows.map((r) => r.attemptId).sort()).toEqual(['r0-2', 'r1-1']);
      expect(summary.completedAttempts).toBe(3);
      expect(summary.status).toBe('completed');
      expect(getFinish()?.completedAttempts).toBe(3);
    });

    it('records the task source kind on every attempt row', async () => {
      const { sink, rows } = recordingSink();
      const loop: AgentLoop = {
        run: async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      await runner.run(baseSpec([{ ...one(), task: loadedTask({ source: { kind: 'mined' } }) }]));
      expect(rows[0]?.source).toBe('mined');
    });

    it('runs everything when the sink has no existingAttempts', async () => {
      const { sink, rows } = recordingSink();
      const loop: AgentLoop = {
        run: async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
        },
      } as unknown as AgentLoop;
      const runner = new SuiteRunner({
        pool: runPool,
        sink,
        now: () => 0,
        prepareHome: home,
        createLoop: async () => ({ loop, dispose: async () => {} }),
        checker: okChecker,
      });
      await runner.run(baseSpec([one('x1'), { ...one('x2'), attempt: 2 }]));
      expect(rows).toHaveLength(2);
    });
  });
});
