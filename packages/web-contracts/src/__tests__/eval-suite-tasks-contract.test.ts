import { describe, expect, it } from 'vitest';
import {
  EvalSuiteTaskOutputSchema,
  EvalSuiteTasksInputSchema,
  EvalSuiteTasksOutputSchema,
  EvalTaskHeldoutDetailSchema,
  EvalTaskHeldoutRowSchema,
} from '../schemas';

// The held-out variants are strict and have no prompt field: a leak is a type error and a parse
// error. The redaction itself is pinned in packages/wiring (eval-tasks.test.ts) and web-api.

const identity = {
  taskId: 'engineer/bugfix/x',
  suiteId: 'engineer',
  category: 'bugfix',
  difficulty: 'easy',
  sourceKind: 'authored',
  outcomes: [{ runId: 'r1', outcome: 'pass' }],
};
const train = { ...identity, split: 'train', graderKind: 'command' };
const held = { ...identity, split: 'heldout' };

describe('evalSuite task browser schemas', () => {
  it('tasks: a train and a held-out row', () => {
    const out = EvalSuiteTasksOutputSchema.parse({
      suiteId: 'engineer',
      counts: { train: 1, heldout: 1 },
      tasks: [train, held],
    });
    expect(out.tasks).toHaveLength(2);
  });

  it('tasks input: split must be train or heldout, search non-empty', () => {
    expect(EvalSuiteTasksInputSchema.safeParse({ suiteId: 's', split: 'all' }).success).toBe(false);
    expect(EvalSuiteTasksInputSchema.safeParse({ suiteId: 's', search: '' }).success).toBe(false);
    expect(EvalSuiteTasksInputSchema.safeParse({ suiteId: 's', split: 'train' }).success).toBe(
      true,
    );
  });

  it('tasks input: a suite id is a slug, never a path', () => {
    for (const bad of ['../x', 'engineer/../reviewer', 'a/b', '.', '..', '-x', 'a b']) {
      expect(EvalSuiteTasksInputSchema.safeParse({ suiteId: bad }).success, bad).toBe(false);
    }
    for (const ok of ['engineer', 'researcher', 'reviewer', 'my_suite-2']) {
      expect(EvalSuiteTasksInputSchema.safeParse({ suiteId: ok }).success, ok).toBe(true);
    }
  });

  it('a held-out row and detail reject a prompt, a checker and a fixture key (strict)', () => {
    for (const key of ['prompt', 'turns', 'grader', 'graderKind', 'fixtureFiles']) {
      expect(EvalTaskHeldoutRowSchema.safeParse({ ...held, [key]: 'leak' }).success).toBe(false);
      expect(EvalTaskHeldoutDetailSchema.safeParse({ ...held, [key]: 'leak' }).success).toBe(false);
      expect(EvalSuiteTaskOutputSchema.safeParse({ ...held, [key]: 'leak' }).success).toBe(false);
    }
  });

  it('a train detail needs its prompt and env', () => {
    const detail = {
      ...identity,
      split: 'train',
      prompt: 'p',
      turns: [],
      env: {
        image: 'i',
        digest: 'sha256:abc',
        network: 'none',
        memoryMb: 1,
        cpu: 1,
        timeoutSec: 1,
      },
      budget: { maxCostUsd: 1, maxToolCalls: 1 },
      grader: { kind: 'command', timeoutSec: null },
      fixtureFiles: ['a'],
      fixtureTruncated: false,
      hasSolution: false,
    };
    expect(EvalSuiteTaskOutputSchema.safeParse(detail).success).toBe(true);
    expect(EvalSuiteTaskOutputSchema.safeParse({ ...detail, prompt: undefined }).success).toBe(
      false,
    );
  });
});
