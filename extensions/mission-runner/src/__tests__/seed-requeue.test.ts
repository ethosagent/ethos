// A seed block never fails the item (live acceptance run): a goal that ended on `seed_folder_diverged`,
// `box_unavailable` or `box_probe_failed` sends its item back to `adopted` (`requeueAfterSeed`), settles its
// hold at what the goal spent, counts no retry, and the bridge leaves it alone for 10 minutes. The bridge
// also never starts a code goal while an earlier-rank done item has no checked commit. Every stall is a
// visible blocked reason with a fix (`blockedCopy`). Enforcers: `createOnGoalEnded`, `ActBridge.#startGoals`,
// `BlockedTracker.observe`, `blockedCopy` in tell/blocked.ts.

import { afterEach, describe, expect, it } from 'vitest';
import { createOnGoalEnded, SEED_REQUEUE_CAP } from '../act/goal-ended';
import { retryCounts, retryFailedItem } from '../retry-item';
import { BlockedTracker, blockedCopy } from '../tell/blocked';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

const SEED_ERROR = 'mission_seed_failed: seed_folder_diverged: notes.txt, src/a.ts';

function hostWithCodeItems(
  items: Array<{ id: string; rank: number; state: 'adopted' | 'done'; goalId?: string }>,
  over: Parameters<typeof hostSetup>[0]['over'] = {},
  level: 0 | 1 | 2 = 2,
) {
  const goals = goalPort();
  const h = hostSetup({ briefs: briefPort([]).port, goals: goals.port, over, level });
  hosts.push(h);
  for (const it of items) {
    h.store.insertBacklogItem({
      id: it.id,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: `Title ${it.id}`,
      bodyMd: 'x',
      kind: 'code',
      rank: it.rank,
    });
    h.store.setBacklogState(it.id, it.state, undefined, it.goalId ?? null);
  }
  return { h, goals };
}
const run = (h: Host) => h.bridge.run(h.mission(), CHARTER);
const ended = (h: Host) =>
  createOnGoalEnded({ store: h.view, machine: h.machine, budget: h.budget });
const holds = (h: Host) =>
  h.store.listReservations('m1').filter((r) => r.id.startsWith('goalhold:'));

describe('a seed block sends the item back to adopted', () => {
  it.each([
    SEED_ERROR,
    'mission_seed_failed: box_unavailable',
    'mission_seed_failed: box_probe_failed',
  ])('requeues on %s, settles the hold at what the goal spent, counts no retry', async (error) => {
    const { h } = hostWithCodeItems([{ id: 'i1', rank: 1, state: 'adopted' }]);
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)({ id: goalId, origin: 'mission:m1', costUsd: 0.25, errorText: error }, 'failed', null);
    const item = h.store.listBacklog('m1')[0];
    expect(item).toMatchObject({ state: 'adopted', goalId: null });
    expect(holds(h)).toMatchObject([{ state: 'spent', spentUsd: 0.25 }]);
    expect(retryCounts(h.store.listEvents('m1'), 'i1').total).toBe(0);
    const goalEnded = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'goal')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);
    expect(goalEnded.at(-1)).toMatchObject({
      code: 'goal_ended',
      item_state: 'adopted',
      requeued: true,
      error,
    });
  });

  it('settles at $0 when the goal never reported a cost, not the whole hold', async () => {
    const { h } = hostWithCodeItems([{ id: 'i1', rank: 1, state: 'adopted' }]);
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)(
      { id: goalId, origin: 'mission:m1', costUsd: null, errorText: SEED_ERROR },
      'failed',
      null,
    );
    expect(holds(h)).toMatchObject([{ state: 'spent', spentUsd: 0 }]);
  });

  it('any other failure still fails the item and settles the whole hold', async () => {
    const { h } = hostWithCodeItems([{ id: 'i1', rank: 1, state: 'adopted' }]);
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)(
      {
        id: goalId,
        origin: 'mission:m1',
        costUsd: null,
        errorText: 'mission_seed_failed: clone_failed',
      },
      'failed',
      null,
    );
    expect(h.store.listBacklog('m1')[0]?.state).toBe('failed');
    expect(holds(h)).toMatchObject([{ state: 'spent', spentUsd: 1 }]);
  });
});

// Review finding 4: the seed-block match is anchored to the start of the goal's error (optionally behind
// `Planning failed: `), so text in the middle of an unrelated error never requeues; and an item that keeps
// hitting the block is parked after `SEED_REQUEUE_CAP` requeues. Enforcer: `createOnGoalEnded`.
describe('the seed-block match is anchored and capped', () => {
  it('requeues the live text, with its Planning failed prefix', async () => {
    const { h } = hostWithCodeItems([{ id: 'i1', rank: 1, state: 'adopted' }]);
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)(
      {
        id: goalId,
        origin: 'mission:m1',
        costUsd: 0,
        errorText: `Planning failed: ${SEED_ERROR}`,
      },
      'failed',
      null,
    );
    expect(h.store.listBacklog('m1')[0]?.state).toBe('adopted');
  });

  it('does not requeue an unrelated error that mentions the text mid-string', async () => {
    const { h } = hostWithCodeItems([{ id: 'i1', rank: 1, state: 'adopted' }]);
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)(
      {
        id: goalId,
        origin: 'mission:m1',
        costUsd: 0,
        errorText: 'The tests printed mission_seed_failed: box_unavailable and then crashed',
      },
      'failed',
      null,
    );
    expect(h.store.listBacklog('m1')[0]?.state).toBe('failed');
  });

  it('parks the item once it was requeued 6 times: failed with the paths, a blocked reason, retryable', async () => {
    let at = Date.now();
    const { h } = hostWithCodeItems([{ id: 'i1', rank: 1, state: 'adopted' }], { now: () => at });
    for (let n = 1; n <= 7; n++) {
      const goalId = (await run(h)).goals[0]?.goalId ?? '';
      expect(goalId).not.toBe('');
      ended(h)(
        { id: goalId, origin: 'mission:m1', costUsd: 0, errorText: SEED_ERROR },
        'failed',
        null,
      );
      expect(h.store.listBacklog('m1')[0]?.state).toBe(
        n <= SEED_REQUEUE_CAP ? 'adopted' : 'failed',
      );
      at += 11 * 60_000;
    }
    const tracker = new BlockedTracker({ store: h.view, audit: h.audit });
    tracker.observe(h.mission(), CHARTER, { start: undefined, budget: {} });
    const open = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'blocked')
      .map((e) => JSON.parse(e.payloadJson) as { code: string; cleared: boolean; fix?: string });
    expect(open.at(-1)).toMatchObject({ code: 'seed_parked', cleared: false });
    expect(open.at(-1)?.fix).toContain('ethos missions idea m1 i1 retry');
    // The one door a parked item has: the owner's retry (`retryFailedItem` accepts a failed item).
    retryFailedItem({ store: h.store, audit: h.audit }, 'm1', 'i1', 'web:admin', undefined);
    expect(h.store.listBacklog('m1')[0]?.state).toBe('adopted');
    // The retry resets the count: the next seed block requeues again instead of parking at once.
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)(
      { id: goalId, origin: 'mission:m1', costUsd: 0, errorText: SEED_ERROR },
      'failed',
      null,
    );
    expect(h.store.listBacklog('m1')[0]?.state).toBe('adopted');
  });

  it('seed_parked copy names the paths and the retry command, or the box when no paths', () => {
    const withPaths = blockedCopy(
      'seed_parked',
      'm1',
      {
        id: 'i1',
        title: 'Add login',
        times: 1,
        error: 'mission_seed_failed: seed_folder_diverged: notes.txt, src/a.ts',
      },
      undefined,
    );
    expect(withPaths.sentence).toContain('Add login');
    expect(withPaths.sentence).toContain('notes.txt, src/a.ts');
    expect(withPaths.fix).toBe(
      'Clear the listed files from the workspace folder (move them out, or commit them to the remote yourself), then run `ethos missions idea m1 i1 retry`.',
    );
    const box = blockedCopy('seed_parked', 'm1', {
      id: 'i1',
      title: 'Add login',
      times: 1,
      error: 'mission_seed_failed: box_unavailable',
    });
    expect(box.fix).toContain('ethos missions preflight m1');
    expect(box.fix).toContain('ethos missions idea m1 i1 retry');
  });
});

describe('the bridge waits 10 minutes after a seed block', () => {
  it('does not start the item again inside 10 minutes, and does after', async () => {
    let at = Date.now();
    const { h, goals } = hostWithCodeItems([{ id: 'i1', rank: 1, state: 'adopted' }], {
      now: () => at,
    });
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)(
      { id: goalId, origin: 'mission:m1', costUsd: 0, errorText: SEED_ERROR },
      'failed',
      null,
    );
    at = Date.now() + 9 * 60_000;
    const soon = await run(h);
    expect(soon.goals).toEqual([]);
    expect(goals.calls).toHaveLength(1);
    expect(soon.startBlocked).toMatchObject({ code: 'seed_waiting', itemId: 'i1' });
    expect(soon.startBlocked?.detail).toContain('notes.txt');
    at = Date.now() + 11 * 60_000;
    const later = await run(h);
    expect(later.goals).toHaveLength(1);
    expect(later.startBlocked).toBeUndefined();
  });
});

// Review finding 1: `waiting_earlier_item` waits only for work a PERSON or the verifier is still deciding.
// A goal that ended done at `verified_host` or `unverified` never gets a checked commit, so waiting for one
// would stall every later item forever. Enforcer: `startWaitOf` (act/start-wait.ts).
describe('the bridge never starts a code goal on top of unaccepted earlier work', () => {
  const earlierThenNext = [
    { id: 'i1', rank: 1, state: 'done' as const, goalId: 'g-old' },
    { id: 'i2', rank: 2, state: 'adopted' as const },
  ];
  type Work = { status?: string; verificationLevel?: string | null; verifiedSha?: string | null };
  const withWork = (
    work: Work | undefined,
    over: Record<string, unknown> = {},
    level: 0 | 1 | 2 = 2,
  ) =>
    hostWithCodeItems(
      earlierThenNext,
      { goalWorkOf: () => work, hasBox: async () => true, ...over } as never,
      level,
    );

  it.each([
    ['needs_review', 'review'],
    ['awaiting_approval', 'approval'],
  ])('waits while the earlier goal is %s, and says why (%s)', async (status, why) => {
    const { h, goals } = withWork({ status, verificationLevel: 'unverified', verifiedSha: null });
    const out = await run(h);
    expect(out.goals).toEqual([]);
    expect(goals.calls).toEqual([]);
    expect(out.startBlocked).toMatchObject({
      code: 'waiting_earlier_item',
      itemId: 'i2',
      title: 'Title i2',
      earlierTitle: 'Title i1',
      earlierWhy: why,
    });
  });

  it('waits while a verified goal has no recorded commit yet', async () => {
    const { h } = withWork({
      status: 'completed',
      verificationLevel: 'verified',
      verifiedSha: null,
    });
    expect((await run(h)).startBlocked).toMatchObject({
      code: 'waiting_earlier_item',
      earlierWhy: 'recording',
    });
  });

  it.each(['verified_host', 'unverified'])(
    'does not wait for a goal that ended done at %s with no commit',
    async (verificationLevel) => {
      const { h, goals } = withWork({ status: 'completed', verificationLevel, verifiedSha: null });
      const out = await run(h);
      expect(out.startBlocked).toBeUndefined();
      expect(out.goals).toHaveLength(1);
      expect(goals.calls).toHaveLength(1);
    },
  );

  it('starts once the earlier work has a checked commit', async () => {
    const { h, goals } = withWork({
      status: 'completed',
      verificationLevel: 'verified',
      verifiedSha: 'a'.repeat(40),
    });
    expect((await run(h)).goals).toHaveLength(1);
    expect(goals.calls).toHaveLength(1);
  });

  it('does not wait at level 1: nothing lands below level 2', async () => {
    const { h } = withWork({ status: 'needs_review', verificationLevel: 'unverified' }, {}, 1);
    const out = await run(h);
    expect(out.startBlocked).toBeUndefined();
    expect(out.goals).toHaveLength(1);
  });

  it('does not wait for a mission with no box (the host provider)', async () => {
    const { h } = withWork(
      { status: 'needs_review', verificationLevel: 'unverified' },
      {
        hasBox: async () => false,
      },
    );
    const out = await run(h);
    expect(out.startBlocked).toBeUndefined();
    expect(out.goals).toHaveLength(1);
  });
});

describe('blocked copy for the new codes', () => {
  it('seed_waiting names the folder, the remote and the paths, with the fix', () => {
    const c = blockedCopy(
      'seed_waiting',
      'm1',
      undefined,
      ['Add login', '/Users/me/app', '/srv/app.git', 'notes.txt, src/a.ts'].join('\n'),
    );
    expect(c.sentence).toBe(
      "Add login is waiting: the workspace folder /Users/me/app has changes that are not on /srv/app.git main or in an earlier goal's work (notes.txt, src/a.ts).",
    );
    expect(c.fix).toBe(
      'Move those files out of the folder, or commit them to /srv/app.git main yourself; the item starts again on its own within 10 minutes.',
    );
  });

  it('seed_waiting for an unreachable box says so and still names a fix', () => {
    const c = blockedCopy('seed_waiting', 'm1', undefined, 'Add login\n\n\n');
    expect(c.sentence).toContain('Add login is waiting');
    expect(c.sentence).toContain('box');
    expect(c.fix).toContain('10 minutes');
  });

  it('waiting_earlier_item names both items and the Goals page', () => {
    const c = blockedCopy('waiting_earlier_item', 'm1', undefined, 'Add tests\nAdd login');
    expect(c.sentence).toBe('Add tests waits for Add login, whose work has not been accepted yet.');
    expect(c.fix).toBe("Accept or retry Add login's goal on the Goals page.");
  });

  it('waiting_earlier_item gives each state the fix that works for it', () => {
    const approval = blockedCopy('waiting_earlier_item', 'm1', undefined, 'B\nA\napproval');
    expect(approval.sentence).toBe('B waits for A, whose checks have not been approved yet.');
    expect(approval.fix).toBe("Approve A's checks on the Goals page.");
    const recording = blockedCopy('waiting_earlier_item', 'm1', undefined, 'B\nA\nrecording');
    expect(recording.sentence).toBe('B waits for A, whose finished work is still being saved.');
    expect(recording.fix).toBe(
      "This clears on its own; if it does not, retry A's goal on the Goals page.",
    );
  });
});

describe('BlockedTracker shows the new codes and clears them', () => {
  it('opens seed_waiting and waiting_earlier_item from the start facts, then clears them', () => {
    const { h } = hostWithCodeItems([{ id: 'i1', rank: 1, state: 'adopted' }]);
    const tracker = new BlockedTracker({ store: h.view, audit: h.audit });
    const open = () =>
      h.store
        .listEvents('m1')
        .filter((e) => e.kind === 'blocked')
        .map((e) => JSON.parse(e.payloadJson) as { code: string; cleared: boolean });
    tracker.observe(h.mission(), CHARTER, {
      start: {
        code: 'waiting_earlier_item',
        itemId: 'i1',
        title: 'B',
        earlierTitle: 'A',
        earlierWhy: 'approval',
      },
    });
    expect(
      h.store
        .listEvents('m1')
        .filter((e) => e.kind === 'blocked')
        .map((e) => (JSON.parse(e.payloadJson) as { fix?: string }).fix)
        .at(-1),
    ).toBe("Approve A's checks on the Goals page.");
    expect(open().at(-1)).toMatchObject({ code: 'waiting_earlier_item', cleared: false });
    tracker.observe(h.mission(), CHARTER, { start: undefined, budget: {} });
    expect(open().at(-1)).toMatchObject({ code: 'waiting_earlier_item', cleared: true });
    tracker.observe(h.mission(), CHARTER, {
      start: { code: 'seed_waiting', itemId: 'i1', title: 'B', detail: 'B\n/f\n/r\nx.txt' },
    });
    expect(open().at(-1)).toMatchObject({ code: 'seed_waiting', cleared: false });
  });
});
