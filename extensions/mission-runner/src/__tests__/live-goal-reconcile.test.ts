// Audit findings 11 and 12. A goal at work writes no mission event for a long time: `no_progress` stays quiet
// while an item is `in_goal` (`BlockedTracker.observe`). And an item left `in_goal` on a goal the goal store
// already holds terminal (its end notification was lost) goes through the normal goal-ended handling on the next
// run (`healEndedGoals` in act/goal-ended.ts, called from `ActBridge.run`), instead of holding the slot forever.

import { afterEach, describe, expect, it } from 'vitest';
import { createOnGoalEnded, type EndedGoalRow, HEAL_GRACE_MS } from '../act/goal-ended';
import { BlockedTracker } from '../tell/blocked';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

const NOW = Date.now();

/** One owner item, adopted; `goal` is what the goal store says of its goal. */
function rigWith(goal: () => EndedGoalRow | null) {
  let onGoalEnded: ReturnType<typeof createOnGoalEnded> | undefined;
  const h = hostSetup({
    briefs: briefPort([]).port,
    goals: goalPort().port,
    over: {
      now: () => NOW,
      goalWorkOf: () => goal(),
      onGoalEnded: (g, status, level) => onGoalEnded?.(g, status, level),
    },
  });
  hosts.push(h);
  onGoalEnded = createOnGoalEnded({ store: h.view, machine: h.machine, budget: h.budget });
  h.store.insertBacklogItem({
    id: 'o1',
    missionId: 'm1',
    sourceKind: 'owner',
    title: 'T1',
    bodyMd: 'x',
    kind: 'other',
    rank: 1,
  });
  h.machine.decideIdea('m1', 'o1', 'adopt', 'web:admin');
  const run = () => h.bridge.run(h.mission(), CHARTER);
  const item = () => h.store.listBacklog('m1').find((i) => i.id === 'o1');
  return { h, run, item };
}

describe('no_progress while a goal is at work (finding 11)', () => {
  it('stays quiet while the item is in_goal, and opens once nothing runs', async () => {
    const r = rigWith(() => ({ status: 'running' }));
    await r.run();
    expect(r.item()?.state).toBe('in_goal');
    const tracker = new BlockedTracker({ store: r.h.view, audit: r.h.audit });
    const opened = () =>
      r.h.store
        .listEvents('m1')
        .filter((e) => e.kind === 'blocked' && e.payloadJson.includes('"cleared":false'))
        .map((e) => (JSON.parse(e.payloadJson) as { code: string }).code);
    for (let i = 0; i < 8; i++) tracker.observe(r.h.mission(), CHARTER, {});
    expect(opened()).not.toContain('no_progress');
    r.h.machine.settleBacklogForGoal('goal-1', 'done', {
      status: 'completed',
      verificationLevel: null,
    });
    for (let i = 0; i < 8; i++) tracker.observe(r.h.mission(), CHARTER, {});
    expect(opened()).toContain('no_progress');
  });
});

describe('an in_goal item whose goal already ended heals through the goal-ended handling (finding 12)', () => {
  const ended = (status: string, extra: Partial<EndedGoalRow> = {}): EndedGoalRow => ({
    status,
    origin: 'mission:m1',
    costUsd: 0.4,
    completedAt: NOW - HEAL_GRACE_MS - 1,
    ...extra,
  });

  it.each([
    ['completed', 'done'],
    ['failed', 'failed'],
    ['exhausted', 'failed'],
    ['cancelled', 'parked'],
  ])('a %s goal settles the item %s, with its hold settled at the cost', async (status, state) => {
    let goal: EndedGoalRow = { status: 'running' };
    const r = rigWith(() => goal);
    await r.run();
    expect(r.item()?.state).toBe('in_goal');
    goal = ended(status);
    await r.run();
    // A failed item may already be diagnosed and started again in the same run, so the end event is the proof.
    const settled = r.h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'goal' && e.payloadJson.includes('"code":"goal_ended"'));
    expect(settled).toHaveLength(1);
    expect(JSON.parse(settled[0]?.payloadJson ?? '{}')).toMatchObject({
      goal_id: 'goal-1',
      status,
      item_state: state,
    });
    const hold = r.h.store.listReservations('m1').find((x) => x.id.startsWith('goalhold:o1:'));
    expect(hold).toMatchObject({ state: 'spent', spentUsd: 0.4 });
  });

  it('a seed block heals as a seed requeue, not a failure', async () => {
    let goal: EndedGoalRow = { status: 'running' };
    const r = rigWith(() => goal);
    await r.run();
    goal = ended('failed', { errorText: 'mission_seed_failed: seed_folder_diverged: a.ts' });
    await r.run();
    const ends = r.h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'goal' && e.payloadJson.includes('"code":"goal_ended"'));
    expect(JSON.parse(ends[0]?.payloadJson ?? '{}')).toMatchObject({ requeued: true });
    expect(r.item()?.state).toBe('adopted');
  });

  it.each([
    ['a running goal', { status: 'running' }],
    ['an interrupted goal (a restart resumes it)', { status: 'interrupted' }],
    [
      'a goal that ended inside the grace window',
      { status: 'completed', completedAt: NOW - 1_000 },
    ],
  ])('%s is left alone', async (_label, row) => {
    let goal: EndedGoalRow = { status: 'running' };
    const r = rigWith(() => goal);
    await r.run();
    goal = row;
    await r.run();
    expect(r.item()?.state).toBe('in_goal');
  });
});
