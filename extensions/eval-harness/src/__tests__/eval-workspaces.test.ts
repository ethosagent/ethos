// Plan 08 Task 1.5: an eval run's id is in the session key (`eval:<runId>:[<personality>:]<task>`),
// so two runs of one case get two sandbox workspaces, and `onCaseEnd(sessionKey)` fires once
// per case after its turn drained, which wiring binds to destroying the case's workspace.
import type { AgentLoop } from '@ethosagent/core';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { AgentEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { EvalRunner } from '../runner';

function recordingLoop(order: string[]) {
  const keys: string[] = [];
  const loop = {
    run: async function* (_p: string, opts: { sessionKey: string }): AsyncGenerator<AgentEvent> {
      keys.push(opts.sessionKey);
      yield { type: 'text_delta', text: 'ok' };
      yield { type: 'done', text: 'ok', turnCount: 1 };
      order.push(`drained:${opts.sessionKey}`);
    },
  } as unknown as AgentLoop;
  return { loop, keys };
}

const expected = new Map([['t1', { id: 't1', expected: 'ok' }]]);

describe('EvalRunner run ids and case end (Task 1.5)', () => {
  it('two runs of one case use two session keys, so two workspaces', async () => {
    const order: string[] = [];
    const { loop, keys } = recordingLoop(order);
    const storage = new InMemoryStorage();
    for (const runId of ['r1', 'r2']) {
      await new EvalRunner(loop, {
        concurrency: 1,
        outputPath: `/out-${runId}.jsonl`,
        defaultScorer: 'contains',
        storage,
        runId,
      }).run(
        [
          { id: 't1', prompt: 'q', personalityId: 'engineer' },
          { id: 't2', prompt: 'q' },
        ],
        expected,
      );
    }
    expect(keys).toEqual([
      'eval:r1:engineer:t1',
      'eval:r1:t2',
      'eval:r2:engineer:t1',
      'eval:r2:t2',
    ]);
  });

  it('onCaseEnd fires once per case with its key, after the turn drained', async () => {
    const order: string[] = [];
    const { loop } = recordingLoop(order);
    const stats = await new EvalRunner(loop, {
      concurrency: 1,
      outputPath: '/out.jsonl',
      defaultScorer: 'contains',
      storage: new InMemoryStorage(),
      runId: 'r9',
      onCaseEnd: async (key) => {
        order.push(`end:${key}`);
      },
    }).run([{ id: 't1', prompt: 'q' }], expected);
    expect(stats.passed).toBe(1);
    expect(order).toEqual(['drained:eval:r9:t1', 'end:eval:r9:t1']);
  });

  it('a failing onCaseEnd never changes the score; the record carries the error', async () => {
    const storage = new InMemoryStorage();
    const stats = await new EvalRunner(recordingLoop([]).loop, {
      concurrency: 1,
      outputPath: '/out.jsonl',
      defaultScorer: 'contains',
      storage,
      runId: 'r1',
      onCaseEnd: async () => {
        throw new Error('destroy refused');
      },
    }).run([{ id: 't1', prompt: 'q' }], expected);
    expect(stats.passed).toBe(1);
    expect(await storage.read('/out.jsonl')).toContain('workspace release failed: destroy refused');
  });

  it('without a run id the key keeps the old eval:<task> shape', async () => {
    const { loop, keys } = recordingLoop([]);
    await new EvalRunner(loop, {
      concurrency: 1,
      outputPath: '/o.jsonl',
      defaultScorer: 'contains',
      storage: new InMemoryStorage(),
    }).run([{ id: 't1', prompt: 'q' }], expected);
    expect(keys).toEqual(['eval:t1']);
  });
});
