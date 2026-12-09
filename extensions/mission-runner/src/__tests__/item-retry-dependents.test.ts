// Live mission auth-flow-local (2026-12-09): item 4 "Implement secure server-side sessions" failed 3 of 3 attempts
// on one check ("the junit report is missing"); the YOLO review called that `item_skip` ("found nothing a retry
// could fix"), the item was rejected, and item 5 "Build sign-up flow", which builds on it, started at once.
// Now: a goal out of attempts rejects for an item retry (`item_retry`), the item is diagnosed and retried with a fresh
// goal whose brief lists the failing checks verbatim, at most `AUTO_RETRIES` times; an item later items build on is
// never skipped (parked, `dependency_stop`), and a later item never starts while an earlier one it builds on stopped.
// A skip recorded before this guard is undone on the next YOLO run. Enforcers: `yoloReviewPolicy` (goal-approval.ts),
// `retryFailedItems` / `reopenSkipped` (act/retry-failed.ts), `writeDiagnosis` (`verdictGaps`), `previousAttemptOf`,
// `skipFailedItem` / `retryFailedItem` (retry-item.ts), `stoppedEarlierOf` / `startWaitOf` (act/start-wait.ts).

import type { MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { DiagnoseVerdict } from '../act/diagnose-evidence';
import { ITEM_SKIP_TOOL } from '../retry-item';
import { BlockedTracker, openBlockedAll } from '../tell/blocked';
import { OWNER } from './fixtures';
import { type World, world } from './question-fixtures';
import { V0 } from './version-fixtures';

/** The live verdict's failing check (gap shortened), as the verifier wrote it. */
const GAP =
  'Run the complete Jest suite with a machine-readable JUnit result.: the junit report is missing';
const VERDICT: DiagnoseVerdict = {
  perCriterion: [
    { id: 'session-auth-suite', pass: false, status: 'fail', gap: GAP },
    { id: 'strict-build', pass: true, status: 'pass' },
  ],
};
/** The live goal's only signal: a review reason no diagnosis rule matches. */
const REVIEW = {
  reason:
    'runner_config_changed: test infra changed: jest.config.cjs (**/jest.config.*) | deps_changed: package.json changed',
};

async function seeded(): Promise<World> {
  const w = world('yolo', {
    versions: [V0],
    diagnoseReads: {
      goal: () => ({ status: 'failed' }),
      events: () => [{ eventType: 'review_requested', payload: REVIEW, createdAt: 1 }],
      attempts: () => [{ verdict: VERDICT }],
    },
  });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  for (const [id, title, rank] of [
    ['sessions', 'Implement secure server-side sessions', 3],
    ['signup', 'Build sign-up flow', 4],
  ] as const) {
    w.h.store.insertBacklogItem({
      id,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title,
      bodyMd: `Build ${id}`,
      kind: 'code',
      rank,
    });
  }
  return w;
}

const run = (w: World) => w.h.bridge.run(w.h.mission(), w.c);
const events = (w: World): MissionEvent[] => w.h.store.listEvents('m1');
const stateOf = (w: World, id: string) =>
  w.h.store.listBacklog('m1').find((i) => i.id === id)?.state;
const goalOf = (w: World, id: string) =>
  w.h.store.listBacklog('m1').find((i) => i.id === id)?.goalId;
const fail = (w: World, goalId: string) =>
  w.h.machine.settleBacklogForGoal(goalId, 'failed', { status: 'failed', verificationLevel: null });
const payloads = (w: World, kind: string) =>
  events(w)
    .filter((e) => e.kind === kind)
    .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);
const blocked = (w: World, start: Awaited<ReturnType<typeof run>>['startBlocked']) => {
  new BlockedTracker({ store: w.h.view, audit: w.h.audit }).observe(w.h.mission(), w.c, {
    start,
    yolo: true,
  });
  return openBlockedAll(events(w));
};

/** Starts `sessions` (one code goal in flight, so `signup` waits), then fails its goal. */
async function sessionsFailed(w: World): Promise<string> {
  const first = await run(w);
  expect(first.goals.map((g) => g.itemId)).toEqual(['sessions']);
  const goalId = goalOf(w, 'sessions') ?? '';
  fail(w, goalId);
  return goalId;
}

describe('problem 1: an item out of goal attempts is retried with a fresh goal, never skipped quietly', () => {
  it('diagnoses the verdict gaps and retries the item; the brief lists the failing check verbatim', async () => {
    const w = await seeded();
    await sessionsFailed(w);
    const ran = await run(w);
    expect(ran.goals.map((g) => g.itemId)).toEqual(['sessions']);
    expect(payloads(w, 'item_diagnosed')[0]).toMatchObject({
      rule: 'failing_checks',
      action: 'retry',
      gaps: [`session-auth-suite: ${GAP}`],
    });
    const retry = payloads(w, 'decision').find((p) => p.decision === 'retry');
    expect(retry?.reason).toBe('retry 1 of 2');
    const brief = w.goals.calls.at(-1)?.bodyMd ?? '';
    expect(brief).toContain('## Previous attempt');
    expect(brief).toContain(`- session-auth-suite: ${GAP}`);
  });

  it('a review skip of an item later items build on is diagnosed and retried, not skipped', async () => {
    const w = await seeded();
    const goalId = await sessionsFailed(w);
    w.h.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'mission:auto',
      refStore: 'goals',
      refId: `goal-review:${goalId}:3`,
      payload: { verdict: 'allow', mode: 'yolo', tool: ITEM_SKIP_TOOL, target: goalId },
    });
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['sessions']);
    expect(payloads(w, 'fyi').some((p) => p.code === 'item_skipped')).toBe(false);
  });

  it('past its retries an item later items build on is parked loudly, and its dependent waits with the fix', async () => {
    const w = await seeded();
    await sessionsFailed(w);
    for (let n = 0; n < 2; n++) {
      await run(w);
      fail(w, goalOf(w, 'sessions') ?? '');
    }
    const ran = await run(w);
    expect(stateOf(w, 'sessions')).toBe('parked');
    expect(payloads(w, 'decision').at(-1)).toMatchObject({
      decision: 'park',
      tool: 'dependency_stop',
      dependents: ['signup'],
    });
    expect(payloads(w, 'fyi').find((p) => p.code === 'item_stopped')?.title).toContain(
      '1 later item builds on it',
    );
    expect(payloads(w, 'fyi').some((p) => p.code === 'item_skipped')).toBe(false);
    expect(ran.goals).toEqual([]);
    expect(stateOf(w, 'signup')).toBe('adopted');
    const open = blocked(w, ran.startBlocked).find((r) => r.code === 'waiting_earlier_item');
    expect(open?.sentence).toContain(
      'Build sign-up flow waits for Implement secure server-side sessions',
    );
    expect(open?.fix).toContain('`ethos missions idea m1 sessions retry`');
    // The owner's retry is the way out of the park.
    expect(w.h.machine.decideIdea('m1', 'sessions', 'retry', OWNER.id).state).toBe('adopted');
  });

  it('the last item of a version, with nothing built on it, is still skipped past its retries', async () => {
    const w = await seeded();
    w.h.store.setBacklogState('signup', 'done');
    await run(w);
    for (let n = 0; n < 3; n++) {
      fail(w, goalOf(w, 'sessions') ?? '');
      await run(w);
    }
    expect(stateOf(w, 'sessions')).toBe('rejected');
    expect(payloads(w, 'fyi').some((p) => p.code === 'item_skipped')).toBe(true);
  });
});

describe('problem 2: a stopped dependency holds its dependents', () => {
  it('a failed earlier item keeps the later one from starting while the mission works on it', async () => {
    const w = await seeded();
    await sessionsFailed(w);
    // The diagnosis model is absent and the failure has no gaps: the item blocks, it does not retry.
    w.h.store.setBacklogState('sessions', 'parked');
    const ran = await run(w);
    expect(ran.goals).toEqual([]);
    expect(ran.startBlocked).toMatchObject({
      code: 'waiting_earlier_item',
      itemId: 'signup',
      earlierId: 'sessions',
      earlierWhy: 'stopped',
    });
  });
});

describe('live recovery: a skip recorded before the guard is undone on the next YOLO run', () => {
  /** The live state: `sessions` rejected by the mission's `item_skip`, its goal's verdict naming one failing check. */
  async function legacySkip(w: World): Promise<string> {
    const goalId = await sessionsFailed(w);
    const skip = w.h.audit.append({
      missionId: 'm1',
      kind: 'decision',
      actor: 'mission:auto',
      refStore: 'missions',
      refId: 'sessions',
      payload: {
        decision: 'reject',
        tool: ITEM_SKIP_TOOL,
        via: 'mission_yolo',
        item_id: 'sessions',
        reason: `the mission's review of goal ${goalId} found nothing a retry could fix`,
      },
    });
    w.h.store.setBacklogState('sessions', 'rejected', skip.id);
    return goalId;
  }

  it('the item is diagnosed and retried with a fresh goal carrying the gaps; the dependent waits', async () => {
    const w = await seeded();
    const old = await legacySkip(w);
    const ran = await run(w);
    expect(ran.goals.map((g) => g.itemId)).toEqual(['sessions']);
    expect(goalOf(w, 'sessions')).not.toBe(old);
    expect(payloads(w, 'decision').find((p) => p.decision === 'retry')?.reason).toBe(
      "retry 1 of 2: later items build on it, so the mission's skip is undone",
    );
    expect(w.goals.calls.at(-1)?.bodyMd).toContain(`- session-auth-suite: ${GAP}`);
    expect(stateOf(w, 'signup')).toBe('adopted');
  });

  it('a skipped item with its retries spent blocks its dependent with the owner command, which works', async () => {
    const w = await seeded();
    for (const n of [1, 2]) {
      w.h.audit.append({
        missionId: 'm1',
        kind: 'decision',
        actor: 'mission:auto',
        refStore: 'missions',
        refId: 'sessions',
        payload: { decision: 'retry', item_id: 'sessions', reason: `retry ${n} of 2` },
      });
    }
    await legacySkip(w);
    const ran = await run(w);
    expect(ran.goals).toEqual([]);
    expect(stateOf(w, 'signup')).toBe('adopted');
    expect(ran.startBlocked).toMatchObject({ itemId: 'signup', earlierWhy: 'stopped' });
    const open = blocked(w, ran.startBlocked).find((r) => r.code === 'waiting_earlier_item');
    expect(open?.fix).toContain('`ethos missions idea m1 sessions retry`');
    // `ethos missions idea auth-flow-local plan-v0-653bd0e6570c retry` on a skipped item:
    expect(w.h.machine.decideIdea('m1', 'sessions', 'retry', OWNER.id).state).toBe('adopted');
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['sessions']);
  });
});
