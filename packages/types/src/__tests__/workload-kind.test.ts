// `workloadKindOf` (packages/types/src/execution.ts): the workload a workspace
// key belongs to, read by the sandbox workload router (plan 08 S8). An unknown
// prefix is `null` so callers refuse rather than guess.

import { describe, expect, it } from 'vitest';
import { workloadKindOf } from '../execution';

describe('workloadKindOf', () => {
  it.each([
    ['goal:g1', 'goals'],
    ['eval:r1:c1', 'evals'],
    ['job:j9', 'jobs'],
    ['session:telegram:123', 'chat'],
  ] as const)('%s → %s', (key, kind) => {
    expect(workloadKindOf(key)).toBe(kind);
  });

  it.each(['', 'goal', 'telegram:123', 'Goal:g1', 'workspace:x'])('%j → null', (key) => {
    expect(workloadKindOf(key)).toBeNull();
  });
});
