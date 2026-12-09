// Plan missions Task 2.5 review F2: the bridge holds a goal's estimate before the goal exists, so
// the budget sees real spend; the goal's end settles the hold; a refused or failed create gives it back.

import { afterEach, describe, expect, it } from 'vitest';
import { createOnGoalEnded } from '../act/goal-ended';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

/** A host with `n` owner-adopted items (rank 1..n) waiting for a goal. */
function hostWith(
  n: number,
  over: Parameters<typeof hostSetup>[0]['over'] = {},
  goals: ReturnType<typeof goalPort> = goalPort(),
) {
  const h = hostSetup({ briefs: briefPort([]).port, goals: goals.port, over });
  hosts.push(h);
  for (let i = 1; i <= n; i++) {
    h.store.insertBacklogItem({
      id: `o${i}`,
      missionId: 'm1',
      sourceKind: 'owner',
      title: `T${i}`,
      bodyMd: 'x',
      kind: 'other',
      rank: i,
    });
    h.machine.decideIdea('m1', `o${i}`, 'adopt', 'web:admin');
  }
  return { h, goals };
}
const run = (h: Host) => h.bridge.run(h.mission(), CHARTER);
const fyis = (h: Host) =>
  h.store
    .listEvents('m1')
    .filter((e) => e.kind === 'fyi')
    .map((e) => (JSON.parse(e.payloadJson) as { code: string }).code);
const holds = (h: Host) =>
  h.store.listReservations('m1').filter((r) => r.id.startsWith('goalhold:'));

describe('the bridge reserves a goal estimate before the goal exists', () => {
  it('holds the estimate, so the day budget sees it', async () => {
    const { h, goals } = hostWith(1);
    await run(h);
    expect(goals.calls).toHaveLength(1);
    expect(holds(h)).toMatchObject([{ state: 'held', reservedUsd: 1 }]);
    const day = new Date().toISOString().slice(0, 10);
    expect(h.store.spentToday(day, 'm1').heldUsd).toBe(1);
  });

  it('refuses a goal the reserve refuses: no goal, the item stays adopted, an fyi says why', async () => {
    // Day cap 1.5: the first $1 hold fits, the second does not (the reserve is the race-free check).
    const { h, goals } = hostWith(2, { caps: async () => ({ dayUsd: 1.5, globalDayUsd: 100 }) });
    const out = await run(h);
    expect(out.goals).toHaveLength(1);
    expect(goals.calls).toHaveLength(1);
    const states = Object.fromEntries(h.store.listBacklog('m1').map((i) => [i.id, i.state]));
    expect(states).toEqual({ o1: 'in_goal', o2: 'adopted' });
    expect(fyis(h)).toContain('budget_refused_day_cap');
    expect(holds(h)).toHaveLength(1);
  });

  it('stops at the first cap refusal: one refusal event pair per tick, and the run reports it', async () => {
    // Day cap 1.5, $1 per goal: o1 starts, o2 is refused, o3 is not even tried (the same $1 hold).
    const { h } = hostWith(3, { caps: async () => ({ dayUsd: 1.5, globalDayUsd: 100 }) });
    const out = await run(h);
    expect(out.goals).toHaveLength(1);
    expect(out.budgetRefused).toEqual({ code: 'day_cap', usd: 1, capUsd: 1.5, usedUsd: 1 });
    expect(fyis(h).filter((c) => c === 'budget_refused_day_cap')).toHaveLength(1);
    expect(fyis(h).filter((c) => c === 'budget_refused')).toHaveLength(1);
    // Every later tick with the same refusal adds the same bounded pair, never one per item.
    const again = await run(h);
    expect(again.budgetRefused?.code).toBe('day_cap');
    expect(fyis(h).filter((c) => c === 'budget_refused_day_cap')).toHaveLength(2);
  });

  it('reports no refusal when every goal starts', async () => {
    const { h } = hostWith(1);
    expect((await run(h)).budgetRefused).toBeUndefined();
  });

  it('fails closed with no all-missions ceiling', async () => {
    const { h, goals } = hostWith(1, { caps: async () => ({ dayUsd: 10 }) });
    await run(h);
    expect(goals.calls).toHaveLength(0);
    expect(h.store.listBacklog('m1')[0]?.state).toBe('adopted');
    expect(fyis(h)).toContain('budget_refused_no_global_ceiling');
  });

  it('releases the hold when the create is refused', async () => {
    const failing = {
      port: {
        create: async () => {
          throw new Error('goal store down');
        },
      },
      calls: [],
    } as unknown as ReturnType<typeof goalPort>;
    const { h } = hostWith(1, {}, failing);
    await run(h);
    expect(h.store.listBacklog('m1')[0]?.state).toBe('adopted');
    expect(holds(h)).toMatchObject([{ state: 'released' }]);
    expect(fyis(h)).toContain('goal_create_failed');
  });

  it('a claim retried after a crash reuses the hold it left, never a second one', async () => {
    const { h, goals } = hostWith(1, { reclaimAfterMs: 0, now: () => Date.now() + 60_000 });
    // The dead process claimed the item and held $1, then died before the goal was linked.
    const dead = await h.budget.reserve({
      missionId: 'm1',
      actor: 'mission:m1',
      usd: 1,
      ttlMs: 3_600_000,
      id: 'goalhold:o1:dead',
    });
    expect(dead.ok).toBe(true);
    h.machine.claimBacklogForGoal('m1', 'o1', { reclaimBefore: new Date(0).toISOString() });
    await run(h);
    expect(goals.calls).toHaveLength(1);
    expect(holds(h)).toMatchObject([{ id: 'goalhold:o1:dead', state: 'held' }]);
  });
});

describe('the goal end settles its hold', () => {
  const ended = (h: Host) =>
    createOnGoalEnded({ store: h.view, machine: h.machine, budget: h.budget });

  it('settles with the goal cost when known', async () => {
    const { h } = hostWith(1);
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)({ id: goalId, origin: 'mission:m1', costUsd: 0.4 }, 'completed', null);
    expect(holds(h)).toMatchObject([{ state: 'spent', spentUsd: 0.4 }]);
    expect(h.store.listBacklog('m1')[0]?.state).toBe('done');
  });

  it('a failed goal settles at what it spent, not the whole hold (live: $1 hold, $0.021 spent)', async () => {
    const { h } = hostWith(1);
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)({ id: goalId, origin: 'mission:m1', costUsd: 0.021 }, 'failed', null);
    expect(holds(h)).toMatchObject([{ state: 'spent', spentUsd: 0.021 }]);
  });

  it('settles the whole hold when the cost is unknown, and never twice', async () => {
    const { h } = hostWith(1);
    const goalId = (await run(h)).goals[0]?.goalId ?? '';
    ended(h)({ id: goalId, origin: 'mission:m1', costUsd: null }, 'failed', null);
    ended(h)({ id: goalId, origin: 'mission:m1', costUsd: 0.1 }, 'failed', null);
    expect(holds(h)).toMatchObject([{ state: 'spent', spentUsd: 1 }]);
  });

  it('ignores a goal that is not a mission goal', () => {
    const { h } = hostWith(1);
    expect(() =>
      ended(h)({ id: 'g-web', origin: 'web', costUsd: 5 }, 'completed', null),
    ).not.toThrow();
  });
});

describe('sizes the hold to what the budget has left (audit finding 2)', () => {
  const capsOf = (dayUsd: number, more: Record<string, number> = {}) => ({
    caps: async () => ({ dayUsd, globalDayUsd: 100, ...more }),
    estimateUsd: (item: { id: string }) => (item.id === 'o3' ? 0.5 : 3),
  });

  it('a $3 cap with $4 left today: the first goal holds $3, the next starts with the $1 left', async () => {
    const { h, goals } = hostWith(2, capsOf(4));
    const out = await run(h);
    expect(out.goals).toHaveLength(2);
    expect(goals.calls.map((c) => c.maxCostUsd)).toEqual([3, 1]);
    expect(holds(h).map((r) => r.reservedUsd)).toEqual([3, 1]);
    expect(out.budgetRefused).toBeUndefined();
  });

  it('the hold never passes the one-off cap', async () => {
    const { h, goals } = hostWith(1, capsOf(10, { oneOffMaxUsd: 2 }));
    await run(h);
    expect(goals.calls[0]?.maxCostUsd).toBe(2);
  });

  it('under the floor the floor is asked for and refused; a smaller hold after it is still tried', async () => {
    // $3.6 a day: o1 holds $3; o2 would get $0.6, under the $1 floor, so it asks $1 and is refused;
    // o3 (a $0.5 cap, under the refused $1) still fits and starts.
    const { h, goals } = hostWith(3, capsOf(3.6));
    const out = await run(h);
    expect(out.budgetRefused).toMatchObject({ code: 'day_cap', usd: 1 });
    expect(goals.calls.map((c) => c.maxCostUsd)).toEqual([3, 0.5]);
    const states = Object.fromEntries(h.store.listBacklog('m1').map((i) => [i.id, i.state]));
    expect(states).toEqual({ o1: 'in_goal', o2: 'adopted', o3: 'in_goal' });
  });
});

describe('the goal cap comes from the mission charter', () => {
  it('estimateUsd is asked with the charter, and its answer is the goal maxCostUsd and the hold', async () => {
    const seen: unknown[] = [];
    const { h, goals } = hostWith(1, {
      estimateUsd: (_item, charter) => {
        seen.push(charter?.grant.spend?.usd_per_day);
        return 4;
      },
    });
    await run(h);
    expect(seen).toContain(10);
    expect(goals.calls[0]?.maxCostUsd).toBe(4);
    expect(holds(h)).toMatchObject([{ state: 'held', reservedUsd: 4 }]);
  });
});
