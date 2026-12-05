import { describe, expect, it, vi } from 'vitest';
import { SQLiteGoalStore } from '../index';

// `resumeForDrafting` (task GAPS-2, D13): the operator's opt-in check drafting claims an interrupted or
// clarification-parked goal. It is its own transition so the generic `resumeGoal` can never start a
// `needs_clarification` goal (resumeGoal accepts failed / cancelled / interrupted only).

function makeGoal(store: SQLiteGoalStore) {
  return store.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'cli',
    title: 't',
    goalText: 'g',
  });
}

describe('SQLiteGoalStore.resumeForDrafting', () => {
  it('resumeForDrafting claims interrupted and needs_clarification goals with a new lease and resume count +1', () => {
    const store = new SQLiteGoalStore(':memory:');
    for (const status of ['interrupted', 'needs_clarification'] as const) {
      const goal = makeGoal(store);
      store.updateStatus(goal.id, status);
      expect(store.resumeForDrafting(goal.id, 'runner-a:1')).toBe(true);
      const after = store.get(goal.id);
      expect(after?.status).toBe('running');
      expect(after?.resumeCount).toBe(1);
      expect(store.heartbeatGoal(goal.id, 'runner-a:1')).toBe(true);
      expect(store.heartbeatGoal(goal.id, 'runner-b:1')).toBe(false);
    }
  });

  it('resumeForDrafting refuses running, awaiting_approval, failed and completed goals', () => {
    const store = new SQLiteGoalStore(':memory:');
    for (const status of ['running', 'awaiting_approval', 'failed', 'completed'] as const) {
      const goal = makeGoal(store);
      store.updateStatus(goal.id, status);
      expect(store.resumeForDrafting(goal.id, 'runner-a:1')).toBe(false);
      expect(store.get(goal.id)?.status).toBe(status);
      expect(store.get(goal.id)?.resumeCount).toBe(0);
    }
  });

  it('of two concurrent resumeForDrafting calls exactly one wins', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = makeGoal(store);
    store.updateStatus(goal.id, 'needs_clarification');
    const results = await Promise.all([
      Promise.resolve().then(() => store.resumeForDrafting(goal.id, 'runner-a:1')),
      Promise.resolve().then(() => store.resumeForDrafting(goal.id, 'runner-b:1')),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(store.get(goal.id)?.resumeCount).toBe(1);
  });

  it('the generic resumeGoal still refuses a needs_clarification goal', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = makeGoal(store);
    store.updateStatus(goal.id, 'needs_clarification');
    expect(store.resumeGoal(goal.id, 'runner-a:1')).toBe(false);
  });
});

describe('SQLiteGoalStore.restoreAfterDrafting', () => {
  it('restoreAfterDrafting puts the prior status back and drops the lease in one write (U7)', () => {
    const store = new SQLiteGoalStore(':memory:');
    for (const prior of ['interrupted', 'needs_clarification'] as const) {
      const goal = makeGoal(store);
      store.updateStatus(goal.id, prior);
      expect(store.resumeForDrafting(goal.id, 'runner-a:1')).toBe(true);
      expect(store.restoreAfterDrafting(goal.id, 'runner-a:1', prior)).toBe(true);
      expect(store.get(goal.id)?.status).toBe(prior);
      expect(store.heartbeatGoal(goal.id, 'runner-a:1')).toBe(false);
      expect(store.interruptStale(0)).toEqual([]);
    }
  });

  it('restoreAfterDrafting refuses another run, a cancelled goal and a prior status drafting cannot start from', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = makeGoal(store);
    store.updateStatus(goal.id, 'interrupted');
    store.resumeForDrafting(goal.id, 'runner-a:1');
    expect(store.restoreAfterDrafting(goal.id, 'runner-b:1', 'interrupted')).toBe(false);
    expect(store.restoreAfterDrafting(goal.id, 'runner-a:1', 'completed' as never)).toBe(false);
    expect(store.get(goal.id)?.status).toBe('running');
    store.updateStatus(goal.id, 'cancelled');
    expect(store.restoreAfterDrafting(goal.id, 'runner-a:1', 'interrupted')).toBe(false);
    expect(store.get(goal.id)?.status).toBe('cancelled');
  });

  it('restoreAfterDrafting appends checks_drafted { skipped: none_proposed } after the plan_start, in the same write', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = makeGoal(store);
    store.updateStatus(goal.id, 'interrupted');
    store.resumeForDrafting(goal.id, 'runner-a:1');
    store.appendEvent(goal.id, 'plan_start', {});
    expect(store.restoreAfterDrafting(goal.id, 'runner-a:1', 'interrupted')).toBe(true);
    const events = store.getEvents(goal.id);
    const last = events[events.length - 1];
    expect(last?.eventType).toBe('checks_drafted');
    expect(last?.payload).toEqual({ skipped: 'none_proposed' });
    expect(events.map((e) => e.eventType).indexOf('plan_start')).toBeLessThan(events.length - 1);
  });

  it('a refused restoreAfterDrafting appends no event, and a failed append rolls the status back', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = makeGoal(store);
    store.updateStatus(goal.id, 'interrupted');
    store.resumeForDrafting(goal.id, 'runner-a:1');
    const before = store.getEvents(goal.id).length;
    expect(store.restoreAfterDrafting(goal.id, 'runner-b:1', 'interrupted')).toBe(false);
    expect(store.getEvents(goal.id)).toHaveLength(before);
    vi.spyOn(store, 'appendEvent').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => store.restoreAfterDrafting(goal.id, 'runner-a:1', 'interrupted')).toThrow(
      'disk full',
    );
    expect(store.get(goal.id)?.status).toBe('running');
  });
});
