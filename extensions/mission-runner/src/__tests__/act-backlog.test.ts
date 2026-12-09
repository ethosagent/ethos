// Plan missions Task 2.5a: the machine's backlog writers and the mission side of onGoalEnded.

import { afterEach, describe, expect, it } from 'vitest';
import { COST_CAP_TEXT_PREFIX, createOnGoalEnded } from '../act/goal-ended';
import { briefPort, goalPort, hostSetup, tmpFile } from './bridge-fixtures';

const stores: Array<{ close(): void }> = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function adoptedItem(file?: string) {
  const h = hostSetup({
    ...(file ? { file } : {}),
    briefs: briefPort([]).port,
    goals: goalPort().port,
  });
  stores.push(h.store);
  if (h.store.listBacklog('m1').length === 0) {
    h.store.insertBacklogItem({
      id: 'o1',
      missionId: 'm1',
      sourceKind: 'owner',
      title: 'T',
      bodyMd: 'x',
      kind: 'other',
      rank: 1,
    });
    h.machine.decideIdea('m1', 'o1', 'adopt', 'web:admin');
  }
  return h;
}
const FUTURE = new Date(Date.now() + 60_000).toISOString();

describe('MissionStateMachine backlog writers', () => {
  it('adoptByMission refuses an owner actor and another mission id', () => {
    const h = adoptedItem();
    h.store.insertBacklogItem({
      id: 'p1',
      missionId: 'm1',
      sourceKind: 'brief',
      title: 'P',
      bodyMd: 'x',
      kind: 'other',
      rank: 2,
    });
    expect(() => h.machine.adoptByMission('m1', 'p1', 'web:admin')).toThrow(/actor_not_mission/);
    expect(() => h.machine.adoptByMission('m1', 'p1', 'mission:other')).toThrow(
      /actor_not_mission/,
    );
    expect(h.machine.adoptByMission('m1', 'p1', 'mission:m1').state).toBe('adopted');
  });

  it('two handles on one file: exactly one claim wins', () => {
    const file = tmpFile();
    const a = adoptedItem(file);
    const b = hostSetup({
      file,
      briefs: briefPort([]).port,
      goals: goalPort().port,
      idPrefix: 'b',
    });
    stores.push(b.store);
    const wins = [a, b].map((h) =>
      h.machine.claimBacklogForGoal('m1', 'o1', { reclaimBefore: '0' }),
    );
    expect(wins.filter((w) => w !== null)).toHaveLength(1);
  });

  it('claim refuses a mission that is not active', () => {
    const h = adoptedItem();
    h.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'x' } },
      'web:admin',
    );
    expect(h.machine.claimBacklogForGoal('m1', 'o1', { reclaimBefore: FUTURE })).toBeNull();
  });

  it('link is idempotent for the same goal and refuses another', () => {
    const h = adoptedItem();
    h.machine.claimBacklogForGoal('m1', 'o1', { reclaimBefore: '0' });
    expect(h.machine.linkBacklogGoal('m1', 'o1', 'g1', 'mission:m1')?.goalId).toBe('g1');
    expect(h.machine.linkBacklogGoal('m1', 'o1', 'g1', 'mission:m1')?.goalId).toBe('g1');
    expect(h.machine.linkBacklogGoal('m1', 'o1', 'g2', 'mission:m1')).toBeNull();
    expect(h.store.listEvents('m1').filter((e) => e.kind === 'goal')).toHaveLength(1);
  });
});

describe('createOnGoalEnded settles the backlog item', () => {
  function linked() {
    const h = adoptedItem();
    h.machine.claimBacklogForGoal('m1', 'o1', { reclaimBefore: '0' });
    h.machine.linkBacklogGoal('m1', 'o1', 'g1', 'mission:m1');
    const ended = createOnGoalEnded({ store: h.store, machine: h.machine, budget: h.budget });
    return { h, ended };
  }
  const state = (h: ReturnType<typeof adoptedItem>) => h.store.listBacklog('m1')[0]?.state;

  it.each([
    ['completed', 'done'],
    ['exhausted', 'failed'],
    ['failed', 'failed'],
    ['cancelled', 'parked'],
  ] as const)('%s -> %s, once', (status, to) => {
    const { h, ended } = linked();
    ended({ id: 'g1', origin: 'mission:m1', costUsd: null }, status, 'verified');
    expect(state(h)).toBe(to);
    const events = h.store.listEvents('m1').length;
    ended({ id: 'g1', origin: 'mission:m1', costUsd: null }, status, 'verified');
    expect(h.store.listEvents('m1')).toHaveLength(events);
  });

  it('a goal that failed on its cost cap leaves the item in_goal: a wait for budget (budget-stop.ts), not a failure', () => {
    const { h, ended } = linked();
    const errorText = `${COST_CAP_TEXT_PREFIX}: spent $1.32 of $1.00.`;
    ended({ id: 'g1', origin: 'mission:m1', costUsd: 1.32, errorText }, 'failed', null);
    expect(state(h)).toBe('in_goal');
    const ends = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'goal')
      .map((e) => JSON.parse(e.payloadJson))
      .filter((x) => x.code === 'goal_ended');
    expect(ends).toEqual([]);
  });

  it('an exhausted goal carries its errorText (e.g. the work was not committed) on goal_ended', () => {
    const { h, ended } = linked();
    const errorText = 'Verification never ran: the work was not committed.';
    ended({ id: 'g1', origin: 'mission:m1', costUsd: 1, errorText }, 'exhausted', null);
    const p = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'goal')
      .map((e) => JSON.parse(e.payloadJson))
      .find((x) => x.code === 'goal_ended');
    expect(p).toMatchObject({ status: 'exhausted', error: errorText });
    expect(p.reason).toBeUndefined();
  });

  it('any other failure adds no reason', () => {
    const { h, ended } = linked();
    ended({ id: 'g1', origin: 'mission:m1', costUsd: 1, errorText: 'Aborted' }, 'failed', null);
    const p = h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'goal')
      .map((e) => JSON.parse(e.payloadJson))
      .find((x) => x.code === 'goal_ended');
    expect(p.reason).toBeUndefined();
  });

  it('ignores a goal that is not the mission item origin or has no item', () => {
    const { h, ended } = linked();
    ended({ id: 'g1', origin: 'web', costUsd: null }, 'completed', null);
    ended({ id: 'g1', origin: 'mission:other', costUsd: null }, 'completed', null);
    ended({ id: 'nope', origin: 'mission:m1', costUsd: null }, 'completed', null);
    expect(state(h)).toBe('in_goal');
  });
});
