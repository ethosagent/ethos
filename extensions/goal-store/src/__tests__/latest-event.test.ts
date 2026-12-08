import { describe, expect, it } from 'vitest';
import { SQLiteGoalStore } from '../index';

const base = { userId: 'u', personalityId: 'p', title: 't', goalText: 'x', origin: 'web' } as const;

// Plan B1: the mission page reads each goal's newest structural event every poll, without loading the
// goal's tool and text events.
describe('SQLiteGoalStore.latestEventOf', () => {
  it('returns the newest event of the listed types, by seq, and only for that goal', () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = store.create(base);
    const other = store.create(base);
    store.appendEvent(g.id, 'plan_start', {});
    store.appendEvent(g.id, 'attempt_start', { attemptN: 1 });
    store.appendEvent(g.id, 'tool_start', { tool: 'terminal' });
    store.appendEvent(g.id, 'attempt_start', { attemptN: 2 });
    store.appendEvent(g.id, 'turn_text', { text: 'hi' });
    store.appendEvent(other.id, 'verify_start', { attemptN: 9 });

    const last = store.latestEventOf(g.id, ['plan_start', 'attempt_start', 'verify_start']);
    expect(last?.eventType).toBe('attempt_start');
    expect(last?.payload).toEqual({ attemptN: 2 });
    expect(store.latestEventOf(g.id, ['plan_start'])?.eventType).toBe('plan_start');
    expect(store.latestEventOf(g.id, ['review_requested'])).toBeNull();
    expect(store.latestEventOf(g.id, [])).toBeNull();
    store.close();
  });
});
