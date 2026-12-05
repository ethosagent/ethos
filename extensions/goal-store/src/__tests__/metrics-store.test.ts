import type { VerificationLevel } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SQLiteGoalStore } from '../index';
import { MetricsGoalStore } from '../metrics-store';

const MIN = 60_000;
const T0 = Date.parse('2026-03-01T00:00:00Z');

const indexNames = (db: { prepare(sql: string): { all(): unknown[] } }): string[] =>
  (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
      name: string;
    }>
  ).map((r) => r.name);

class BaseProbe extends SQLiteGoalStore {
  indexNames = (): string[] => indexNames(this.db);
}

class Probe extends MetricsGoalStore {
  sqls: string[] = [];
  spy(): void {
    const prepare = this.db.prepare.bind(this.db);
    vi.spyOn(this.db, 'prepare').mockImplementation(((sql: string) => {
      this.sqls.push(sql);
      return prepare(sql);
    }) as never);
  }
  indexNames = (): string[] => indexNames(this.db);
  plan(sql: string): string {
    const params = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 'x');
    return (
      this.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join('\n');
  }
}

describe('MetricsGoalStore', () => {
  let store: Probe;
  let n = 0;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    store = new Probe(':memory:');
    n = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    store.close();
  });
  const at = (min: number) => vi.setSystemTime(T0 + min * MIN);
  const goal = () =>
    store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: `g${++n}`,
    });
  const win = (since: number, until: number) =>
    store.metricsWindow(T0 + since * MIN, T0 + until * MIN);

  it('returns the goals that overlap the window, ends measured by the last thing that happened', () => {
    at(0);
    const before = goal(); // completed before the window
    at(5);
    store.updateStatus(before.id, 'completed', { completedAt: Date.now() });
    at(20);
    const staleFailed = goal(); // failed (no completedAt) before the window: last event at 22
    at(22);
    store.appendEvent(staleFailed.id, 'turn_text', {});
    store.updateStatus(staleFailed.id, 'failed', { errorText: 'x' });
    at(30);
    const failedInside = goal();
    at(31);
    store.appendEvent(failedInside.id, 'turn_text', {});
    at(150);
    const running = goal(); // started in the window
    at(500);
    goal(); // started after the window
    at(0);
    const data = win(100, 200);
    expect(data.goals.map((g) => g.id).sort()).toEqual([running.id].sort());
    const wide = win(25, 200);
    expect(wide.goals.map((g) => g.id).sort()).toEqual([failedInside.id, running.id].sort());
    expect(win(22, 200).goals.map((g) => g.id)).toContain(staleFailed.id);
    expect(win(23, 200).goals.map((g) => g.id)).not.toContain(staleFailed.id);
  });

  it('maps level and reopen; a null level stays null', () => {
    at(1);
    const a = goal();
    store.updateStatus(a.id, 'completed', {
      completedAt: Date.now(),
      verificationLevel: 'verified' as VerificationLevel,
    });
    store.recordReview(a.id, null, { kind: 'reopen', note: 'x', decidedBy: 'me', via: 'web' });
    const b = goal();
    store.updateStatus(b.id, 'completed', { completedAt: Date.now() });
    const byId = new Map(win(0, 10).goals.map((g) => [g.id, g]));
    expect(byId.get(a.id)).toMatchObject({
      status: 'completed',
      verificationLevel: 'verified',
      reopened: true,
      completedAt: T0 + MIN,
    });
    expect(byId.get(b.id)).toMatchObject({ verificationLevel: null, reopened: false });
  });

  it('reads only the verifier events, the attempts finished in the window, and the locks', () => {
    at(1);
    const g = goal();
    store.appendEvent(g.id, 'turn_text', {});
    store.appendEvent(g.id, 'checks_drafted', { awaiting: true });
    store.appendEvent(g.id, 'lock_violation', { detail: 'd' });
    const attempt = (k: number, completedAt: number | null, verdict: object | null) =>
      store.saveAttempt({
        goalId: g.id,
        n: k,
        sessionKey: `s${k}`,
        outputMd: 'big'.repeat(100),
        artifacts: null,
        verdict: verdict as never,
        strategyUsed: 'first',
        costUsd: null,
        traceId: null,
        startedAt: T0,
        completedAt,
      });
    const v = { score: 1, perCriterion: [], lockSha256: 'c'.repeat(64) };
    attempt(1, T0 + 10 * MIN, v); // inclusive lower bound
    attempt(2, T0 + 20 * MIN, v); // inclusive upper bound
    attempt(3, T0 + 10 * MIN - 1, v);
    attempt(4, T0 + 20 * MIN + 1, v);
    attempt(5, T0 + 15 * MIN, null);
    attempt(6, null, v);
    const data = win(10, 20);
    expect(data.events.map((e) => e.eventType)).toEqual(['checks_drafted', 'lock_violation']);
    expect(data.attempts.map((a) => a.completedAt).sort()).toEqual([T0 + 10 * MIN, T0 + 20 * MIN]);
    expect(data.attempts[0]).not.toHaveProperty('outputMd');
    expect(data.locks).toEqual([]);
  });

  it('a completed goal is alive until its completedAt, even with no later event or attempt', () => {
    at(0);
    const g = goal();
    store.updateStatus(g.id, 'completed', { completedAt: T0 + 50 * MIN });
    expect(win(40, 60).goals.map((x) => x.id)).toEqual([g.id]);
    expect(win(51, 60).goals).toEqual([]);
  });

  it('the schema owner creates the goal_events_type index on a fresh store', () => {
    const base = new BaseProbe(':memory:');
    expect(base.indexNames()).toContain('goal_events_type');
    base.close();
  });

  it('knownGoalIds answers for any number of ids', () => {
    const ids = Array.from({ length: 1200 }, () => goal().id);
    const known = store.knownGoalIds([...ids, 'nope']);
    expect(known.size).toBe(1200);
    expect(known.has('nope')).toBe(false);
  });

  it('query count does not grow with the failed goals outside the window; events read is index-driven', () => {
    at(1);
    for (let i = 0; i < 1200; i++) {
      const g = goal();
      store.appendEvent(g.id, 'turn_text', {});
      store.appendEvent(g.id, 'tool_end', {});
      store.updateStatus(g.id, 'failed', { errorText: 'x' });
    }
    store.sqls = [];
    store.spy();
    const none = win(100, 200);
    expect(none.goals).toEqual([]);
    expect(none.events).toEqual([]);
    expect(store.sqls.length).toBeLessThanOrEqual(1);

    store.sqls = [];
    const all = win(0, 10);
    expect(all.goals).toHaveLength(1200);
    expect(all.events).toEqual([]);
    // one goals query, then 3 id-chunks of 500 for events, attempts, locks and nothing per goal
    expect(store.sqls.length).toBeLessThanOrEqual(1 + 3 * 3);
    const eventsSql = store.sqls.find((s) => s.includes('FROM goal_events') && s.includes('IN ('));
    expect(eventsSql).toBeDefined();
    expect(store.plan(eventsSql ?? '')).not.toMatch(/SCAN (e|goal_events)\b(?! USING)/);
  });
});
