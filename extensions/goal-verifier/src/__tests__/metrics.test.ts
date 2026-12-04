import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { ExecutableCheck, VerificationLevel, VerifierSpec } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeVerifierMetrics, type UsageRow } from '../metrics';

const MIN = 60_000;
const T0 = Date.parse('2026-03-01T00:00:00Z');
const strong: ExecutableCheck = {
  id: 'c1',
  description: 'tests',
  kind: 'test',
  run: 'pnpm test',
  lockFiles: [],
  report: 'junit',
};
const weak: ExecutableCheck = { id: 'c1', description: 'x', kind: 'file', path: 'a', exists: true };

function specOf(checks: ExecutableCheck[]): VerifierSpec {
  return { version: 1, checks, rubric: [], threshold: 1 };
}

describe('computeVerifierMetrics', () => {
  let store: SQLiteGoalStore;
  let n = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    store = new SQLiteGoalStore(':memory:');
    n = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    store.close();
  });

  const at = (min: number) => vi.setSystemTime(T0 + min * MIN);

  function goal() {
    return store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: `g${++n}`,
    });
  }

  function lock(goalId: string, checks: ExecutableCheck[]) {
    store.lockChecks({
      goalId,
      payload: {
        v: 1,
        goalId,
        goalTextSha256: 'a'.repeat(64),
        spec: specOf(checks),
        lockedFiles: [],
        baseline: { gitHead: null, manifestSha256: 'b'.repeat(64) },
        sandbox: { image: 'i', imagesByDriver: {} },
        judge: { panel: [] },
        tier: 'T1',
      },
      payloadSha256: 'c'.repeat(64),
      approvedBy: 'me',
      approvedVia: 'web',
      tier: 'T1',
    });
  }

  function complete(goalId: string, level: VerificationLevel | undefined) {
    store.updateStatus(goalId, 'completed', {
      completedAt: Date.now(),
      ...(level ? { verificationLevel: level } : {}),
    });
  }

  const noUsage = async (): Promise<UsageRow[]> => [];
  const run = (
    since = 0,
    until = 600,
    usage: (a: number, b: number) => Promise<UsageRow[]> = noUsage,
  ) => computeVerifierMetrics({ store, usage, since: T0 + since * MIN, until: T0 + until * MIN });

  it('empty window: zeros and null percentiles', async () => {
    const m = await run();
    expect(m.completed).toBe(0);
    expect(m.falseDoneRate).toBe(0);
    expect(m.executableCheckShare).toBe(0);
    expect(m.reviewMinutes).toEqual({ count: 0, p50: null, p90: null });
    expect(m.approvalMinutes).toEqual({ count: 0, p50: null, p90: null });
    expect(m.completedByLevel).toEqual({
      verified: 0,
      verified_host: 0,
      human: 0,
      unverified: 0,
      legacy: 0,
      pre_verifier: 0,
    });
    expect(m.window).toEqual({
      since: new Date(T0).toISOString(),
      until: new Date(T0 + 600 * MIN).toISOString(),
    });
  });

  it('false-done is reopens over completed, overall and per level; unstamped goals are pre_verifier', async () => {
    const ids: Array<[VerificationLevel | undefined, boolean]> = [
      ['verified', false],
      ['verified', true],
      ['unverified', false],
      [undefined, false],
    ];
    at(10);
    for (const [level, reopened] of ids) {
      const g = goal();
      complete(g.id, level);
      if (reopened) {
        store.recordReview(g.id, null, {
          kind: 'reopen',
          note: 'wrong',
          decidedBy: 'me',
          via: 'web',
        });
      }
    }
    const m = await run();
    expect(m.completed).toBe(4);
    expect(m.completedByLevel).toMatchObject({ verified: 2, unverified: 1, pre_verifier: 1 });
    expect(m.falseDone).toBe(1);
    expect(m.falseDoneRate).toBeCloseTo(0.25);
    expect(m.falseDoneRateByLevel).toEqual({ verified: 0.5, unverified: 0 });
  });

  it('a goal completed outside the window is not counted, even when reopened inside it', async () => {
    at(1);
    const g = goal();
    complete(g.id, 'verified');
    at(300);
    store.recordReview(g.id, null, { kind: 'reopen', note: 'x', decidedBy: 'me', via: 'web' });
    const m = await run(100, 600);
    expect(m.completed).toBe(0);
    expect(m.falseDone).toBe(0);
  });

  it('executable-check share: skipped small/creator/origin goals leave the denominator', async () => {
    at(1);
    const withCheck = goal();
    lock(withCheck.id, [strong]);
    const lockedNoChecks = goal();
    lock(lockedNoChecks.id, []);
    const awaiting = goal();
    store.appendEvent(awaiting.id, 'checks_drafted', { awaiting: true });
    for (const reason of ['small', 'creator', 'origin']) {
      store.appendEvent(goal().id, 'checks_drafted', { skipped: reason });
    }
    goal(); // mode off: no verifier event, never eligible
    const m = await run();
    expect(m.eligibleGoals).toBe(3);
    expect(m.goalsWithExecutableCheck).toBe(1);
    expect(m.executableCheckShare).toBeCloseTo(1 / 3);
  });

  it('weak-spec share counts locks with no strong check', async () => {
    at(1);
    lock(goal().id, [strong]);
    lock(goal().id, [weak]);
    lock(goal().id, [weak]);
    const m = await run();
    expect(m.weakSpecShare).toBeCloseTo(2 / 3);
  });

  it('review minutes pair review_started with the next human decision; percentiles use nearest rank', async () => {
    for (const [start, end] of [
      [10, 12],
      [20, 25],
      [30, 40],
      [50, 51],
    ]) {
      const g = goal();
      at(start - 1);
      store.appendEvent(g.id, 'review_requested', {});
      at(start as number);
      store.appendEvent(g.id, 'review_started', { actor: 'me' });
      at(end as number);
      store.appendEvent(g.id, 'review_decided', { kind: 'accept' });
    }
    // a reopen decision with no preceding review_started is not a review
    const r = goal();
    at(60);
    store.appendEvent(r.id, 'review_decided', { kind: 'reopen' });
    const m = await run();
    expect(m.reviewMinutes).toEqual({ count: 4, p50: 2, p90: 10 });
  });

  it('approval minutes run from the approval request to the lock', async () => {
    const a = goal();
    at(5);
    store.appendEvent(a.id, 'checks_drafted', { awaiting: true });
    at(9);
    lock(a.id, [strong]);
    const m = await run();
    expect(m.approvalMinutes).toEqual({ count: 1, p50: 4, p90: 4 });
  });

  it('contested, test-infra and lock-violation rates over verified attempts', async () => {
    at(1);
    const g = goal();
    const attempt = (k: number, verdict: object) =>
      store.saveAttempt({
        goalId: g.id,
        n: k,
        sessionKey: `s${k}`,
        outputMd: null,
        artifacts: null,
        verdict: verdict as never,
        strategyUsed: 'first',
        costUsd: null,
        traceId: null,
        startedAt: Date.now(),
        completedAt: Date.now(),
      });
    const base = { score: 0, lockSha256: 'c'.repeat(64) };
    attempt(1, { ...base, perCriterion: [{ id: 'r', evidence: '', status: 'contested' }] });
    attempt(2, { ...base, perCriterion: [], flags: ['test_infra_changed'] });
    attempt(3, { ...base, perCriterion: [] });
    attempt(4, { ...base, perCriterion: [] });
    attempt(5, { score: 1, perCriterion: [] }); // legacy judge verdict: no lock, not a verified attempt
    store.appendEvent(g.id, 'lock_violation', { detail: 'd' });
    const m = await run();
    expect(m.contestedRate).toBeCloseTo(1 / 4);
    expect(m.testInfraFlagRate).toBeCloseTo(1 / 4);
    expect(m.lockViolations).toBe(1);
  });

  it('verify spend sums goal_judge usage rows that name a goal, and asks for the window', async () => {
    const g = goal();
    const usage = vi.fn(
      async (_from: number, _to: number): Promise<UsageRow[]> => [
        { sourceRef: g.id, costUsd: 0.25, kind: 'goal_judge' },
        { sourceRef: g.id, costUsd: 0.5, kind: 'goal_judge' },
        { sourceRef: g.id, costUsd: 9, kind: 'smart_approver' },
        { sourceRef: 'someone-else', costUsd: 7, kind: 'goal_judge' },
      ],
    );
    const m = await run(0, 600, usage);
    expect(m.verifySpendUsd).toBeCloseTo(0.75);
    expect(usage).toHaveBeenCalledWith(T0, T0 + 600 * MIN);
  });
});
