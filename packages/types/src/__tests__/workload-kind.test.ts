// `workloadKindOf` (packages/types/src/execution.ts): the workload a workspace
// key belongs to, read by the sandbox workload router (plan 08 S8). An unknown
// prefix is `null` so callers refuse rather than guess.

import { describe, expect, it } from 'vitest';
import { evalWorkspaceKey, SANDBOX_WORKLOAD_KINDS, workloadKindOf } from '../execution';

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

describe('SANDBOX_WORKLOAD_KINDS', () => {
  it('lists every kind workloadKindOf can return, in config order', () => {
    expect(SANDBOX_WORKLOAD_KINDS).toEqual(['goals', 'evals', 'jobs', 'chat']);
  });
});

describe('evalWorkspaceKey', () => {
  it.each([
    [{ taskId: 't1' }, 'eval:t1'],
    [{ runId: 'r1', taskId: 't1' }, 'eval:r1:t1'],
    [{ personalityId: 'engineer', taskId: 't1' }, 'eval:engineer:t1'],
    [{ runId: 'r1', personalityId: 'engineer', taskId: 't1' }, 'eval:r1:engineer:t1'],
  ] as const)('%j → %s, an evals key', (parts, key) => {
    expect(evalWorkspaceKey(parts)).toBe(key);
    expect(workloadKindOf(key)).toBe('evals');
  });
});
