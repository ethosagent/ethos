import { describe, expect, it } from 'vitest';
import { SQLiteGoalStore } from '../index';

const base = { userId: 'u', personalityId: 'p', title: 't', goalText: 'x' } as const;

describe('SQLiteGoalStore.findBySourceSession', () => {
  it('finds the goal keyed by (origin, sourceSession), whoever owns it, and nothing else', () => {
    const store = new SQLiteGoalStore(':memory:');
    store.create({ ...base, origin: 'mission:m1', sourceSession: 'backlog:a' });
    const wanted = store.create({ ...base, origin: 'mission:m1', sourceSession: 'backlog:b' });
    store.create({ ...base, origin: 'web', sourceSession: 'backlog:b' });
    expect(store.findBySourceSession('mission:m1', 'backlog:b')?.id).toBe(wanted.id);
    expect(store.findBySourceSession('mission:m2', 'backlog:b')).toBeNull();
    expect(store.findBySourceSession('mission:m1', 'backlog:zzz')).toBeNull();
  });
});
