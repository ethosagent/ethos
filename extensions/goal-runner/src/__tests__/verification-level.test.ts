import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { AcceptanceSpec, AgentEvent } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalRunner } from '../index';
import type { GoalVerifierPort } from '../verifier-port';

function attempt(text: string) {
  return async function* (): AsyncGenerator<AgentEvent> {
    yield { type: 'done', text, turnCount: 1 };
  };
}

async function waitForStatus(store: SQLiteGoalStore, id: string, status: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    if (store.get(id)?.status === status) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`Timed out waiting for goal ${id} to reach "${status}"`);
}

describe('GoalRunner — verification level stamp', () => {
  let store: SQLiteGoalStore;

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });

  const make = (acceptanceCriteria?: AcceptanceSpec | null, maxAttempts?: number) =>
    store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'Do the thing',
      ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    });

  it('null criteria completes as unverified', async () => {
    const goal = make(null);
    const judgeCheck = vi.fn().mockResolvedValue({ pass: true, evidence: 'ok' });
    const runner = new GoalRunner({ store, judgeCheck, runAttempt: attempt('out') });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
  });

  it('legacy spec completes as legacy', async () => {
    const goal = make({
      checks: [{ id: 'c1', description: 'the output mentions done', command: 'true' }],
      rubric: [],
      threshold: 0.8,
    });
    const runner = new GoalRunner({
      store,
      runAttempt: attempt('out'),
      execAcceptanceCheck: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    expect(store.get(goal.id)?.verificationLevel).toBe('legacy');
  });

  it('an exhausted null-criteria goal is stamped unverified', async () => {
    const goal = make(null, 1);
    const judgeCheck = vi.fn().mockResolvedValue({ pass: false, evidence: 'no' });
    const runner = new GoalRunner({ store, judgeCheck, runAttempt: attempt('out') });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'exhausted');

    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
  });

  it('non-terminal, failed and cancelled transitions stay NULL', async () => {
    const goal = make(null, 3);
    expect(store.get(goal.id)?.verificationLevel).toBeNull();
    store.updateStatus(goal.id, 'failed', { errorText: 'x' });
    expect(store.get(goal.id)?.verificationLevel).toBeNull();
    const other = make(null, 3);
    store.updateStatus(other.id, 'cancelled');
    expect(store.get(other.id)?.verificationLevel).toBeNull();
  });

  // P30: a goal the verifier skipped is `unverified` even with legacy criteria; mode off keeps `legacy`.
  const SPEC: AcceptanceSpec = {
    checks: [{ id: 'c1', description: 'the output mentions done', command: 'true' }],
    rubric: [],
    threshold: 0.8,
  };
  const skippingPort = (): GoalVerifierPort => ({
    needsApproval: () => ({ outcome: 'skip', reason: 'small' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => 0,
    captureBaseline: async () => {},
    verify: async () => {
      throw new Error('verify must not run for a goal with no lock');
    },
  });

  it('a skipped goal with legacy criteria completes unverified (verifier on)', async () => {
    const goal = make(SPEC);
    const runner = new GoalRunner({
      store,
      verifier: skippingPort(),
      verifierMode: 'optional',
      runAttempt: attempt('out'),
      execAcceptanceCheck: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
  });

  it('a skipped goal with legacy criteria that exhausts is stamped unverified (verifier on)', async () => {
    const goal = make(SPEC, 1);
    const runner = new GoalRunner({
      store,
      verifier: skippingPort(),
      verifierMode: 'optional',
      runAttempt: attempt('out'),
      execAcceptanceCheck: async () => ({ code: 1, stdout: '', stderr: '' }),
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'exhausted');

    expect(store.get(goal.id)?.verificationLevel).toBe('unverified');
  });

  it('mode off with a finish-only verifier keeps legacy for a goal with criteria', async () => {
    const goal = make(SPEC);
    const runner = new GoalRunner({
      store,
      verifier: skippingPort(),
      verifierMode: 'off',
      runAttempt: attempt('out'),
      execAcceptanceCheck: async () => ({ code: 0, stdout: '', stderr: '' }),
    });

    await runner.startGoal(goal.id);
    await waitForStatus(store, goal.id, 'completed');

    expect(store.get(goal.id)?.verificationLevel).toBe('legacy');
  });
});
