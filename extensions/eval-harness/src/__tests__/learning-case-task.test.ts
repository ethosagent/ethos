import { describe, expect, it } from 'vitest';
import { learningCaseTask } from '../learning-export';
import type { LoadedTask } from '../suite/loader';
import type { EvalTask } from '../suite/schema';

const DIGEST = `ghcr.io/ethos/eval@sha256:${'b'.repeat(64)}`;

function task(overrides: Partial<EvalTask> = {}): LoadedTask {
  const manifest: EvalTask = {
    schemaVersion: 1,
    id: 'coach/dialogue/sample',
    personality: 'coach',
    category: 'dialogue',
    difficulty: 'easy',
    input: { prompt: 'ask me a question' },
    env: { image: DIGEST, network: 'none', memoryMb: 256, cpu: 1, timeoutSec: 60 },
    checker: { kind: 'answer', run: '{"match":"regex","expected":"\\\\?"}' },
    budget: { maxCostUsd: 0.1, maxToolCalls: 10 },
    source: { kind: 'authored' },
    ...overrides,
  };
  return {
    manifest,
    dir: 'suites/coach/tasks/sample',
    split: 'train',
    hasChecker: false,
    hasSolution: false,
    taskYaml: '',
  };
}

describe('learningCaseTask (D8.1 replay shape)', () => {
  it('keeps an answer checker with its authored match kind', () => {
    expect(learningCaseTask(task())).toEqual({
      id: 'coach/dialogue/sample',
      prompt: 'ask me a question',
      expected: '\\?',
      match: 'regex',
    });
  });

  it('turns a rubric checker into an llm-judged criterion', () => {
    const t = task({ checker: { kind: 'rubric', run: '  asks one open question  ' } });
    expect(learningCaseTask(t)).toEqual({
      id: 'coach/dialogue/sample',
      prompt: 'ask me a question',
      expected: 'asks one open question',
      match: 'llm',
    });
  });

  it('unwraps a single-child all', () => {
    const t = task({ checker: { all: [{ kind: 'rubric', run: 'kind' }] } });
    expect(learningCaseTask(t)?.match).toBe('llm');
  });

  it('drops what one replay assertion cannot hold', () => {
    expect(
      learningCaseTask(
        task({ checker: { kind: 'tool', run: '{"expected":"x","expectation":"called"}' } }),
      ),
    ).toBeNull();
    expect(
      learningCaseTask(
        task({
          checker: {
            all: [
              { kind: 'rubric', run: 'a' },
              { kind: 'rubric', run: 'b' },
            ],
          },
        }),
      ),
    ).toBeNull();
    expect(learningCaseTask(task({ checker: { kind: 'answer', run: 'not json' } }))).toBeNull();
    expect(learningCaseTask(task({ checker: { kind: 'rubric', run: '   ' } }))).toBeNull();
    expect(learningCaseTask(task({ input: { prompt: 'first', turns: ['second'] } }))).toBeNull();
  });
});
