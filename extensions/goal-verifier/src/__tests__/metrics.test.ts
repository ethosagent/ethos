import { MetricsGoalStore } from '@ethosagent/goal-store/metrics';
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
  let store: MetricsGoalStore;
  let n = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    store = new MetricsGoalStore(':memory:');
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

  it('a goal whose drafting turn proposed nothing is not eligible and not an approval wait (U7)', async () => {
    at(1);
    const none = goal();
    store.appendEvent(none.id, 'checks_drafted', { skipped: 'none_proposed' });
    lock(goal().id, [strong]);
    const m = await run();
    expect(m.eligibleGoals).toBe(1);
    expect(m.approvalMinutes.count).toBe(0);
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

  // ---- the window ([since, until], both ends inclusive) is applied to every metric ----------------------------

  const verified = { score: 1, perCriterion: [], lockSha256: 'c'.repeat(64) };
  function attempt(
    goalId: string,
    k: number,
    completedAt: number | null,
    verdict: object = verified,
  ) {
    store.saveAttempt({
      goalId,
      n: k,
      sessionKey: `s${k}`,
      outputMd: null,
      artifacts: null,
      verdict: verdict as never,
      strategyUsed: 'first',
      costUsd: null,
      traceId: null,
      startedAt: T0,
      completedAt,
    });
  }

  it('completed goals count at both window edges and not one millisecond outside', async () => {
    for (const ms of [99 * MIN - 1, 100 * MIN, 200 * MIN, 200 * MIN + 1]) {
      vi.setSystemTime(T0 + ms);
      complete(goal().id, 'verified');
    }
    const m = await run(100, 200);
    expect(m.completed).toBe(2);
  });

  it('goals started outside the window are not eligible for the executable-check share', async () => {
    for (const min of [99, 201]) {
      at(min);
      lock(goal().id, [strong]);
    }
    at(100);
    lock(goal().id, [strong]);
    at(150);
    store.appendEvent(goal().id, 'checks_drafted', {});
    const m = await run(100, 200);
    expect(m.eligibleGoals).toBe(2);
    expect(m.goalsWithExecutableCheck).toBe(1);
  });

  it('weak-spec share counts only locks approved in the window', async () => {
    at(99);
    lock(goal().id, [weak]);
    at(201);
    lock(goal().id, [weak]);
    at(100);
    lock(goal().id, [strong]);
    at(200);
    lock(goal().id, [weak]);
    const m = await run(100, 200);
    expect(m.weakSpecShare).toBeCloseTo(1 / 2);
  });

  it('review and approval minutes count only decisions and locks inside the window', async () => {
    const review = (start: number, end: number) => {
      at(start);
      const g = goal();
      store.appendEvent(g.id, 'review_started', {});
      at(end);
      store.appendEvent(g.id, 'review_decided', { kind: 'accept' });
    };
    review(90, 99); // decided before
    review(190, 201); // decided after
    review(95, 100); // inclusive lower: 5 minutes
    review(190, 200); // inclusive upper: 10 minutes
    const approve = (ask: number, at_: number) => {
      at(ask);
      const g = goal();
      store.appendEvent(g.id, 'checks_drafted', { awaiting: true });
      at(at_);
      lock(g.id, [strong]);
    };
    approve(90, 99);
    approve(190, 201);
    approve(97, 100); // 3 minutes
    approve(180, 200); // 20 minutes
    const m = await run(100, 200);
    expect(m.reviewMinutes).toEqual({ count: 2, p50: 5, p90: 10 });
    expect(m.approvalMinutes).toEqual({ count: 2, p50: 3, p90: 20 });
  });

  it('review pairing: a new request clears a stale start, the first start wins, only human decisions close it', async () => {
    const g = goal();
    at(1);
    store.appendEvent(g.id, 'review_started', {}); // abandoned
    at(10);
    store.appendEvent(g.id, 'review_requested', {}); // a new request clears it
    at(11);
    store.appendEvent(g.id, 'review_decided', { kind: 'accept' }); // no start: not a review
    at(20);
    store.appendEvent(g.id, 'review_started', {});
    at(22);
    store.appendEvent(g.id, 'review_started', {}); // a second start keeps the first
    at(23);
    store.appendEvent(g.id, 'review_decided', { kind: 'reopen' }); // not a human review decision
    at(25);
    store.appendEvent(g.id, 'review_decided', { kind: 'retry' });
    const m = await run();
    expect(m.reviewMinutes).toEqual({ count: 1, p50: 5, p90: 5 });
  });

  it('approval pairing: the first ask wins, a lock needs an ask, one ask pairs one lock', async () => {
    const g = goal();
    at(1);
    store.appendEvent(g.id, 'checks_drafted', { awaiting: true });
    at(3);
    store.appendEvent(g.id, 'checks_drafted', { awaiting: true }); // a second ask keeps the first
    at(7);
    store.appendEvent(g.id, 'checks_locked', {}); // 6 minutes
    at(9);
    store.appendEvent(g.id, 'checks_locked', {}); // no ask any more: not an approval wait
    const auto = goal();
    at(20);
    store.appendEvent(auto.id, 'checks_drafted', {}); // drafted but never awaited: an auto lock
    at(30);
    store.appendEvent(auto.id, 'checks_locked', {});
    const m = await run();
    expect(m.approvalMinutes).toEqual({ count: 1, p50: 6, p90: 6 });
  });

  it('attempt rates and lock violations count only what happened inside the window', async () => {
    const g = goal();
    const contested = {
      ...verified,
      perCriterion: [{ id: 'r', evidence: '', status: 'contested' }],
    };
    const infra = { ...verified, flags: ['test_infra_changed'] };
    attempt(g.id, 1, T0 + 99 * MIN, contested);
    attempt(g.id, 2, T0 + 201 * MIN, infra);
    attempt(g.id, 3, T0 + 100 * MIN, contested);
    attempt(g.id, 4, T0 + 200 * MIN, verified);
    for (const min of [99, 201, 100, 200]) {
      at(min);
      store.appendEvent(g.id, 'lock_violation', { detail: 'd' });
    }
    const m = await run(100, 200);
    expect(m.contestedRate).toBeCloseTo(1 / 2);
    expect(m.testInfraFlagRate).toBe(0);
    expect(m.lockViolations).toBe(2);
  });

  it('a failed goal that never completed is read only while it was alive in the window', async () => {
    at(10);
    const g = goal();
    at(20);
    store.appendEvent(g.id, 'lock_violation', { detail: 'd' });
    store.updateStatus(g.id, 'failed', { errorText: 'x' });
    expect((await run(0, 30)).lockViolations).toBe(1);
    expect((await run(25, 600)).lockViolations).toBe(0);
  });

  it('no goal drops out of the aggregate however many newer goals exist', async () => {
    at(1);
    const old = goal();
    complete(old.id, 'verified');
    store.recordReview(old.id, null, { kind: 'reopen', note: 'x', decidedBy: 'me', via: 'web' });
    at(2);
    for (let i = 0; i < 5001; i++) goal();
    const m = await run();
    expect(m.completed).toBe(1);
    expect(m.falseDone).toBe(1);
  });

  it('spend counts goal_judge rows of any goal in the store, however old the goal', async () => {
    at(1);
    const g = goal();
    store.updateStatus(g.id, 'failed', { errorText: 'x' });
    at(500);
    const m = await run(400, 600, async () => [
      { sourceRef: g.id, costUsd: 2, kind: 'goal_judge' },
      { sourceRef: 'g_unknown', costUsd: 4, kind: 'goal_judge' },
    ]);
    expect(m.verifySpendUsd).toBe(2);
  });

  it('reads through the two read-only store methods and writes nothing', async () => {
    at(1);
    const g = goal();
    lock(g.id, [strong]);
    store.appendEvent(g.id, 'checks_drafted', { awaiting: true });
    complete(g.id, 'verified');
    const snapshot = () =>
      JSON.stringify([
        store.list(),
        store.getEvents(g.id),
        store.getLock(g.id),
        store.listReviews(g.id),
      ]);
    const before = snapshot();
    const port = {
      metricsWindow: store.metricsWindow.bind(store),
      knownGoalIds: store.knownGoalIds.bind(store),
    };
    const m = await computeVerifierMetrics({
      store: port,
      usage: noUsage,
      since: T0,
      until: T0 + 600 * MIN,
    });
    expect(m.completed).toBe(1);
    expect(snapshot()).toBe(before);
  });

  it('a goal that started before the window but is alive in it is neither eligible nor a weak lock of the window', async () => {
    at(50);
    const g = goal();
    at(60);
    lock(g.id, [weak]); // approved before the window
    at(150);
    store.appendEvent(g.id, 'lock_violation', { detail: 'd' }); // still alive inside it
    const m = await run(100, 200);
    expect(m.lockViolations).toBe(1); // the goal was read...
    expect(m.eligibleGoals).toBe(0); // ...but started before the window
    expect(m.weakSpecShare).toBe(0); // ...and its lock was approved before it
  });
});
