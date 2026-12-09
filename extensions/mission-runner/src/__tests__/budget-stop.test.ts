// A mission goal the runner stopped at its cost cap (`interrupted`, errorText "Budget limit reached: ...") is not a
// goal that "resumes on restart". Live: item 8 of a mission held $5.96, sized to what was left of the machine's $60
// day; the goal stopped at $5.99 and the mission wrote nothing for 11 minutes. `settleBudgetStops`
// (act/budget-stop.ts, called by `ActBridge.run`) writes the feed event once, the blocked reason names the cap that
// bound, and the item starts again with a fresh goal by itself once the budget allows it: no failed attempt counted.

import { afterEach, describe, expect, it } from 'vitest';
import { MissionBudget } from '../act/budget';
import {
  BUDGET_LIMIT_TEXT_PREFIX,
  budgetStopDetail,
  budgetStopReason,
  parseBudgetStop,
} from '../act/budget-stop';
import type { DiagnoseDeps } from '../act/diagnose-item';
import type { EndedGoalRow } from '../act/goal-ended';
import { retryCounts } from '../retry-item';
import { BlockedTracker } from '../tell/blocked';
import { budgetStopCopy } from '../tell/budget-copy';
import { missionFeedOf } from '../tell/feed';
import { goalPhaseOf } from '../tell/goal-phase';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

type Host = ReturnType<typeof hostSetup>;
const hosts: Host[] = [];
afterEach(() => {
  for (const h of hosts.splice(0)) h.store.close();
});

const STOP_TEXT = 'Budget limit reached: LLM $5.99 + compute $0.00 = $5.99 > max $5.96';

/**
 * One adopted item. `globalDayUsd` is the machine's day; `used` is what other goals already spent of it today, so
 * the first goal is sized to what is left (60 - 54.04 = 5.96, the live number). `want` is the item's estimate.
 */
function rig(
  opts: {
    globalDayUsd?: number;
    used?: number;
    want?: number;
    dayUsd?: number;
    diagnose?: DiagnoseDeps;
  } = {},
) {
  const state = { globalDayUsd: opts.globalDayUsd ?? 60, want: opts.want ?? 8 };
  let goal: EndedGoalRow & { maxCostUsd?: number | null } = { status: 'running' };
  const goals = goalPort();
  const h = hostSetup({
    briefs: briefPort([]).port,
    goals: goals.port,
    over: {
      caps: async () => ({ dayUsd: opts.dayUsd ?? 1000, globalDayUsd: state.globalDayUsd }),
      estimateUsd: () => state.want,
      goalWorkOf: () => goal,
      ...(opts.diagnose === undefined ? {} : { diagnose: opts.diagnose }),
    },
  });
  hosts.push(h);
  h.store.insertBacklogItem({
    id: 'o1',
    missionId: 'm1',
    sourceKind: 'owner',
    title: 'Auth flow',
    bodyMd: 'x',
    kind: 'other',
    rank: 1,
  });
  h.machine.decideIdea('m1', 'o1', 'adopt', 'web:admin');
  return { h, goals, state, setGoal: (g: typeof goal) => (goal = g) };
}

async function spendEarlier(h: Host, usd: number): Promise<void> {
  const other = new MissionBudget({
    store: h.store,
    audit: h.audit,
    caps: async () => ({ dayUsd: 1000, globalDayUsd: 1000 }),
  });
  const r = await other.reserve({
    missionId: 'm1',
    actor: 'mission:m1',
    usd,
    ttlMs: 3_600_000,
    id: 'earlier',
  });
  expect(r.ok).toBe(true);
  other.settle('earlier', usd, 'mission:m1');
}

const run = (h: Host) => h.bridge.run(h.mission(), CHARTER);
const stopEvents = (h: Host) =>
  h.store
    .listEvents('m1')
    .filter((e) => e.kind === 'goal' && e.payloadJson.includes('"goal_budget_stopped"'));
const stopped = (cost = 5.99, cap = 5.96): EndedGoalRow & { maxCostUsd: number } => ({
  status: 'interrupted',
  origin: 'mission:m1',
  costUsd: cost,
  maxCostUsd: cap,
  errorText: STOP_TEXT,
});

describe('the live sequence: a goal stopped at the machine day left', () => {
  async function live() {
    const r = rig();
    await spendEarlier(r.h, 54.04);
    await run(r.h);
    // The goal's hold and cap were sized to what was left of the machine's day.
    expect(r.goals.calls[0]?.maxCostUsd).toBeCloseTo(5.96, 2);
    r.setGoal(stopped());
    return r;
  }

  it('names the cap that bound, the spend and the way on: one feed event, the item waits', async () => {
    const r = await live();
    const out = await run(r.h);
    expect(out.budgetStopped).toMatchObject({
      itemId: 'o1',
      goalId: 'goal-1',
      bound: 'global_day',
      spentUsd: 5.99,
      capUsd: 5.96,
    });
    expect(r.h.store.listBacklog('m1')[0]?.state).toBe('in_goal');
    const events = stopEvents(r.h);
    expect(events).toHaveLength(1);
    const p = JSON.parse(events[0]?.payloadJson ?? '{}') as Record<string, string>;
    expect(p.sentence).toContain('$5.99');
    expect(p.sentence).toContain('$5.96');
    expect(p.sentence).toContain("today's");
    expect(p.fix).toContain('00:00 UTC');
    expect(p.fix).toContain('ethos missions settings set maxUsdPerDay');
    // The next tick writes no second event for the same goal.
    await run(r.h);
    expect(stopEvents(r.h)).toHaveLength(1);
    // The feed tells it.
    const feed = missionFeedOf({ events: r.h.store.listEvents('m1'), items: new Map() });
    expect(feed.some((row) => row.sentence.includes('$5.99') && row.tone === 'warning')).toBe(true);
  });

  it('opens a blocked reason with the same words and clears it once the item starts again', async () => {
    const r = await live();
    const out = await run(r.h);
    const tracker = new BlockedTracker({ store: r.h.view, audit: r.h.audit });
    tracker.observe(r.h.mission(), CHARTER, { budget: { stopped: out.budgetStopped } });
    const open = () =>
      r.h.store
        .listEvents('m1')
        .filter((e) => e.kind === 'blocked')
        .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>)
        .filter((p) => p.code === 'goal_budget_stopped');
    expect(open().at(-1)).toMatchObject({ cleared: false });
    expect(String(open().at(-1)?.sentence)).toContain('$5.96');
    expect(String(open().at(-1)?.fix)).not.toMatch(/restart/i);
    tracker.observe(r.h.mission(), CHARTER, { budget: {} });
    expect(open().at(-1)).toMatchObject({ cleared: true });
  });

  it('the item row no longer says it resumes on restart', async () => {
    const r = await live();
    const item = r.h.store.listBacklog('m1')[0];
    if (item === undefined) throw new Error('no item');
    const phase = goalPhaseOf(item, { status: 'interrupted', errorText: STOP_TEXT }, null, []);
    expect(phase.phase).toBe('blocked');
    expect(phase.reason).toContain('$5.99');
    expect(phase.reason).not.toMatch(/restart/i);
    // An interruption for any other reason keeps its words.
    expect(goalPhaseOf(item, { status: 'interrupted' }, null, []).reason).toMatch(/restart/);
  });

  it('continues by itself once the machine day allows it: a fresh goal, the hold settled, no failed attempt', async () => {
    const r = await live();
    await run(r.h);
    expect(r.h.store.listBacklog('m1')[0]?.state).toBe('in_goal');
    // The owner raises the machine limit (`ethos missions settings set maxUsdPerDay 120`); the day reset acts the same.
    r.state.globalDayUsd = 120;
    r.goals.ended.add('goal-1');
    const out = await run(r.h);
    expect(out.budgetStopped).toBeUndefined();
    expect(r.goals.calls).toHaveLength(2);
    expect(r.goals.calls[1]).toMatchObject({ maxCostUsd: 8, attempt: 1 });
    const item = r.h.store.listBacklog('m1')[0];
    expect(item).toMatchObject({ state: 'in_goal', goalId: 'goal-2' });
    const ends = r.h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'goal' && e.payloadJson.includes('"goal_ended"'))
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);
    expect(ends).toMatchObject([
      { goal_id: 'goal-1', status: 'interrupted', item_state: 'adopted', budget_stop: true },
    ]);
    expect(String(ends[0]?.why)).toContain('fresh goal');
    // Not a failed attempt, and no seed wait.
    expect(retryCounts(r.h.store.listEvents('m1'), 'o1').total).toBe(0);
    const holds = r.h.store.listReservations('m1').filter((x) => x.id.startsWith('goalhold:'));
    expect(holds.map((x) => x.state).sort()).toEqual(['held', 'spent']);
    expect(holds.find((x) => x.state === 'spent')?.spentUsd).toBeCloseTo(5.99, 2);
  });

  it('keeps waiting while the day left is not enough for a bigger cap', async () => {
    const r = await live();
    r.state.globalDayUsd = 60.5;
    const out = await run(r.h);
    expect(out.budgetStopped?.bound).toBe('global_day');
    expect(r.goals.calls).toHaveLength(1);
    expect(r.h.store.listBacklog('m1')[0]?.state).toBe('in_goal');
  });
});

describe('the next goal carries what the stopped goal found (a failed attempt is diagnosed, the next carries the fix)', () => {
  const GAP = 'e2e-429: expect(limitedResponse.status()).toBe(429) at e2e/auth.spec.ts:68';
  const diagnoseWith = (attempts: DiagnoseDeps['reads']['attempts']): DiagnoseDeps => ({
    reads: {
      goal: () => ({ status: 'interrupted', errorText: STOP_TEXT }),
      events: () => [],
      ...(attempts === undefined ? {} : { attempts }),
    },
    ask: async () => undefined,
  });

  async function stopAndRestart(diagnose: DiagnoseDeps) {
    const r = rig({ diagnose });
    await spendEarlier(r.h, 54.04);
    await run(r.h);
    r.setGoal(stopped());
    await run(r.h);
    r.state.globalDayUsd = 120;
    r.goals.ended.add('goal-1');
    await run(r.h);
    expect(r.goals.calls).toHaveLength(2);
    return r.goals.calls[1]?.bodyMd ?? '';
  }

  it('lists the stopped goal verdict gaps under "## Previous attempt" and says the goal was cut at its cap', async () => {
    const body = await stopAndRestart(
      diagnoseWith(() => [
        { verdict: { perCriterion: [{ id: 'e2e-429', pass: false, gap: GAP.slice(9) }] } },
        { verdict: null },
      ]),
    );
    expect(body).toContain('## Previous attempt');
    expect(body).toContain('cost cap during attempt 2');
    expect(body).toContain(`- ${GAP}`);
  });

  it('without a verdict says only that the goal was stopped at its cost cap during attempt N', async () => {
    const body = await stopAndRestart(diagnoseWith(() => [{ verdict: null }]));
    expect(body).toContain('## Previous attempt');
    expect(body).toContain('stopped at its cost cap during attempt 1 before it reached a verdict');
    expect(body).not.toContain('- ');
  });
});

describe("the goal's own cap bound", () => {
  it('is a stop for the owner: usd_per_goal is named, and room alone does not start a second goal', async () => {
    const r = rig({ want: 5.96, globalDayUsd: 1000 });
    await run(r.h);
    r.setGoal(stopped());
    const out = await run(r.h);
    expect(out.budgetStopped?.bound).toBe('per_goal');
    expect(r.goals.calls).toHaveLength(1);
    expect(r.h.store.listBacklog('m1')[0]?.state).toBe('in_goal');
    const p = JSON.parse(stopEvents(r.h)[0]?.payloadJson ?? '{}') as Record<string, string>;
    expect(p.fix).toContain('grant.spend.usd_per_goal');
    // Raising the cap (a charter change raises the estimate) starts a fresh goal.
    r.state.want = 12;
    r.goals.ended.add('goal-1');
    await run(r.h);
    expect(r.goals.calls[1]).toMatchObject({ maxCostUsd: 12, attempt: 1 });
  });
});

describe('the words', () => {
  it('parses the runner text and tells each bound', () => {
    expect(STOP_TEXT.startsWith(BUDGET_LIMIT_TEXT_PREFIX)).toBe(true);
    expect(parseBudgetStop(STOP_TEXT)).toEqual({ spentUsd: 5.99, capUsd: 5.96 });
    expect(parseBudgetStop('Budget limit reached ($6.00)')).toEqual({ capUsd: 6 });
    expect(parseBudgetStop('Held: its mission is paused')).toBeUndefined();
    expect(budgetStopReason(STOP_TEXT)).toContain('$5.99 of $5.96');
    const base = { itemId: 'o1', title: 'Auth flow', goalId: 'g', spentUsd: 5.99, capUsd: 5.96 };
    const copy = (bound: 'day' | 'total' | 'one_off' | 'per_goal' | 'global_day') =>
      budgetStopCopy(budgetStopDetail({ ...base, bound, wantUsd: 8 }));
    expect(copy('day').fix).toContain('grant.spend.usd_per_day');
    expect(copy('day').fix).toContain('00:00 UTC');
    expect(copy('total').fix).toContain('grant.spend.usd_total');
    expect(copy('one_off').fix).toContain('grant.spend.one_off_max_usd');
    expect(copy('per_goal').fix).toContain('grant.spend.usd_per_goal');
    for (const b of ['day', 'total', 'one_off', 'per_goal', 'global_day'] as const) {
      expect(`${copy(b).sentence} ${copy(b).fix}`).not.toMatch(/restart|\bgoal_/i);
    }
  });
});
