// Owner decision 3 (plan A2): under YOLO a failed item the mission cannot fix is skipped, never left to
// block its version silently: `failed` to `rejected` by `mission:auto` with tool `item_skip`, a loud
// `item_skipped` fyi, and `skippedByMission` true. The mission's review can ask for the skip on a goal
// (`skipRequested`), and `retryFailedItems` then skips instead of retrying. Enforcers: `skipFailedItem`
// (retry-item.ts), `MissionStateMachine.skipByMission`, `retryFailedItems` (act/retry-failed.ts).

import { describe, expect, it } from 'vitest';
import { ITEM_SKIP_TOOL, skippedByMission, skipRequested } from '../retry-item';
import { type World, world } from './question-fixtures';
import { thrown } from './real-fixtures';
import { V0 } from './version-fixtures';

async function seeded(mode: 'standard' | 'yolo'): Promise<World> {
  const w = world(mode, { versions: [V0] });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  w.h.store.insertBacklogItem({
    id: 'p1',
    missionId: 'm1',
    versionId: 'v0',
    sourceKind: 'plan',
    title: 'p1',
    bodyMd: 'Build it',
    kind: 'other',
    rank: 1,
  });
  return w;
}

const stateOf = (w: World) => w.h.store.listBacklog('m1').find((i) => i.id === 'p1')?.state;
const run = (w: World) => w.h.bridge.run(w.h.mission(), w.c);
const askSkip = (w: World, goalId: string) =>
  w.h.audit.append({
    missionId: 'm1',
    kind: 'decision',
    actor: 'mission:auto',
    refStore: 'goals',
    refId: `goal-review:${goalId}:1`,
    payload: { verdict: 'allow', mode: 'yolo', tool: ITEM_SKIP_TOOL, target: goalId },
  });

describe('skipByMission', () => {
  it('moves a failed item to rejected with a skip decision and a loud fyi', async () => {
    const w = await seeded('yolo');
    w.h.store.setBacklogState('p1', 'failed');
    expect(w.h.machine.skipByMission('m1', 'p1', 'nothing to fix').state).toBe('rejected');
    const events = w.h.store.listEvents('m1');
    expect(skippedByMission(events, 'p1')).toBe(true);
    expect(events.some((e) => e.kind === 'fyi' && e.payloadJson.includes('item_skipped'))).toBe(
      true,
    );
  });

  it.each(['adopted', 'in_goal', 'done', 'parked', 'rejected'] as const)(
    'refuses an item that is %s',
    async (state) => {
      const w = await seeded('yolo');
      w.h.store.setBacklogState('p1', state);
      const err = thrown(() => w.h.machine.skipByMission('m1', 'p1', 'x'));
      expect(String(err)).toContain(`illegal_transition: item p1 is ${state}, not failed`);
    },
  );
});

describe('retryFailedItems honours a skip the review asked for', () => {
  it('skips at once instead of retrying (YOLO)', async () => {
    const w = await seeded('yolo');
    const first = await run(w);
    const goalId = first.goals[0]?.goalId ?? '';
    askSkip(w, goalId);
    expect(skipRequested(w.h.store.listEvents('m1'), goalId)).toBe(true);
    w.h.machine.settleBacklogForGoal(goalId, 'failed', {
      status: 'failed',
      verificationLevel: null,
    });
    const ran = await run(w);
    expect(ran.goals).toEqual([]);
    expect(stateOf(w)).toBe('rejected');
  });

  it('a standard mission never skips', async () => {
    const w = await seeded('standard');
    const first = await run(w);
    const goalId = first.goals[0]?.goalId ?? '';
    askSkip(w, goalId);
    w.h.machine.settleBacklogForGoal(goalId, 'failed', {
      status: 'failed',
      verificationLevel: null,
    });
    await run(w);
    expect(stateOf(w)).toBe('failed');
  });

  it('a setup failure past its retries stays failed for the owner', async () => {
    const w = await seeded('yolo');
    await run(w);
    for (const n of [1, 2, 3]) {
      w.h.machine.settleBacklogForGoal(`goal-${n}`, 'failed', {
        status: 'failed',
        verificationLevel: null,
        extra: { error: 'mission_seed_failed: seed_folder_not_empty: the folder holds files' },
      });
      await run(w);
    }
    expect(stateOf(w)).toBe('failed');
  });
});
