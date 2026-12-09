import { describe, expect, it } from 'vitest';
import { SQLiteGoalStore } from '../index';

describe('SQLiteGoalStore — maxToolCallsPerTurn', () => {
  it('round-trips maxToolCallsPerTurn through create/get', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
      maxToolCallsPerTurn: 50,
    });

    const fetched = store.get(goal.id);
    expect(fetched?.maxToolCallsPerTurn).toBe(50);
  });

  it('yields undefined when maxToolCallsPerTurn is absent', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
    });

    const fetched = store.get(goal.id);
    expect(fetched?.maxToolCallsPerTurn).toBeUndefined();
  });
});

describe('SQLiteGoalStore — completed_at on a goal that ends without its work', () => {
  const make = (store: SQLiteGoalStore) =>
    store.create({ userId: 'u', personalityId: 'p', origin: 'cli', title: 't', goalText: 'x' });

  it.each(['exhausted', 'failed'] as const)('stamps completedAt on updateStatus(%s)', (status) => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = make(store);
    const before = Date.now();
    store.updateStatus(goal.id, status);
    const got = store.get(goal.id);
    expect(got?.completedAt).toBeGreaterThanOrEqual(before);
    store.close();
  });

  it('stamps completedAt through updateRunStatus and keeps an explicit one', () => {
    const store = new SQLiteGoalStore(':memory:');
    const a = make(store);
    const b = make(store);
    expect(store.updateRunStatus(a.id, 'run-1', 'failed')).toBe(true);
    expect(store.get(a.id)?.completedAt).not.toBeNull();
    expect(store.updateRunStatus(b.id, 'run-1', 'exhausted', { completedAt: 42 })).toBe(true);
    expect(store.get(b.id)?.completedAt).toBe(42);
    store.close();
  });

  it('leaves completedAt null for a non-terminal status and clears it when a failed goal resumes', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = make(store);
    store.updateStatus(goal.id, 'running');
    expect(store.get(goal.id)?.completedAt).toBeNull();
    store.updateStatus(goal.id, 'failed');
    expect(store.get(goal.id)?.completedAt).not.toBeNull();
    expect(store.resumeGoal(goal.id, 'run-2')).toBe(true);
    expect(store.get(goal.id)?.completedAt).toBeNull();
    store.close();
  });
});

describe('SQLiteGoalStore — planMd', () => {
  it('defaults planMd to null on a freshly created goal', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
    });

    expect(store.get(goal.id)?.planMd).toBeNull();
  });

  it('round-trips planMd through updateStatus/get', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
    });

    store.updateStatus(goal.id, 'running', { planMd: '## Plan\n1. Do X\n2. Do Y' });

    expect(store.get(goal.id)?.planMd).toBe('## Plan\n1. Do X\n2. Do Y');
  });
});

describe('SQLiteGoalStore — maxIdenticalToolCalls', () => {
  it('round-trips maxIdenticalToolCalls through create/get', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
      maxIdenticalToolCalls: 30,
    });

    const fetched = store.get(goal.id);
    expect(fetched?.maxIdenticalToolCalls).toBe(30);
  });

  it('yields undefined when maxIdenticalToolCalls is absent', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
    });

    const fetched = store.get(goal.id);
    expect(fetched?.maxIdenticalToolCalls).toBeUndefined();
  });
});

describe('SQLiteGoalStore — maxRecoveryAttempts', () => {
  it('round-trips maxRecoveryAttempts through create/get', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
      maxRecoveryAttempts: 5,
    });

    const fetched = store.get(goal.id);
    expect(fetched?.maxRecoveryAttempts).toBe(5);
  });

  it('yields undefined when maxRecoveryAttempts is absent', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
    });

    const fetched = store.get(goal.id);
    expect(fetched?.maxRecoveryAttempts).toBeUndefined();
  });
});

describe('SQLiteGoalStore — allowDangerousToolCalls', () => {
  it('round-trips allowDangerousToolCalls=true through create/get', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
      allowDangerousToolCalls: true,
    });

    const fetched = store.get(goal.id);
    expect(fetched?.allowDangerousToolCalls).toBe(true);
  });

  it('defaults to false when allowDangerousToolCalls is absent', () => {
    const store = new SQLiteGoalStore(':memory:');
    const goal = store.create({
      userId: 'user-1',
      personalityId: 'tester',
      origin: 'cli',
      title: 'Test goal',
      goalText: 'Do the thing',
    });

    const fetched = store.get(goal.id);
    expect(fetched?.allowDangerousToolCalls).toBe(false);
  });
});
