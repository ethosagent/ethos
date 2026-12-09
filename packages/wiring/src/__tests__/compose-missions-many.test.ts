// Task 5.3: ten missions at once. The wake drain serves every mission (a stuck turn, a mission with a
// steady stream of wakes, or a slow turn does not starve the rest), a simulated week stays inside
// every cap, and the budget market's progress feed is wired into the `MissionBudget` that
// `buildActParts` builds.
import { MissionBudget, WakeQueue } from '@ethosagent/mission-runner';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import type { Constitution, MissionCharter } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import {
  ledgerSetup,
  T0,
} from '../../../../extensions/mission-runner/src/__tests__/ledger-fixtures';
import { createMissionStateMachine } from '../../../../extensions/mission-runner/src/state-machine';
import {
  createMissionLedgerView,
  createMissionStoreView,
} from '../../../../extensions/mission-runner/src/store-view';
import { buildActParts } from '../compose-missions-act';
import { createMarketProgress } from '../compose-missions-market';
import { createWakeSettler } from '../compose-missions-wake';
import {
  createWakeDrain,
  MAX_CONCURRENT_WAKE_TURNS,
  STALLED_CEILING_FACTOR,
  WAKE_STALL_MS,
  type WakeTurnEvent,
  type WakeTurnInput,
} from '../compose-missions-wake-drain';

const MIN = 60 * 1000;
const TICK = 5 * MIN;
const DAY_MS = 24 * 60 * MIN;
const CI = { kind: 'git', event: 'ci_failed' } as const;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `m${i + 1}`);

type Script = (input: WakeTurnInput) => AsyncIterable<WakeTurnEvent>;

const costing =
  (usd: number): Script =>
  () =>
    (async function* () {
      yield { type: 'usage', estimatedCostUsd: usd };
      yield { type: 'done' };
    })();

/** Ten (or n) active missions over one in-memory store, the real queue, budget and drain. */
function rig(
  opts: {
    n?: number;
    caps?: { dayUsd: number; globalDayUsd: number };
    maxConcurrent?: number;
    timeoutMs?: number;
    abortGraceMs?: number;
    maxPending?: number;
    market?: boolean;
    script?: (m: string, input: WakeTurnInput) => AsyncIterable<WakeTurnEvent>;
  } = {},
) {
  const holder = { clock: { t: T0 } };
  const store = new SQLiteMissionStore(':memory:', { now: () => holder.clock.t });
  const missions = ids(opts.n ?? 10);
  for (const id of missions) {
    store.insertMission({
      id,
      personalityId: 'engineer',
      title: id,
      charterPath: `missions/${id}/charter.yaml`,
      charterSha256: 'a'.repeat(64),
      level: 1,
      mode: 'standard',
      traceId: `trace-${id}`,
    });
  }
  const caps = opts.caps ?? { dayUsd: 100, globalDayUsd: 1000 };
  const s = ledgerSetup({ store, caps });
  holder.clock = s.clock;
  const { machine } = createMissionStateMachine({ store, audit: s.audit });
  for (const id of missions) {
    machine.transition(id, { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'web:admin');
  }
  const view = createMissionStoreView(store);
  const budget =
    opts.market === false
      ? s.budget
      : new MissionBudget({
          store: s.lstore,
          audit: s.audit,
          caps: async () => caps,
          now: () => s.clock.t,
          market: { progress: createMarketProgress(view) },
        });
  let n = 0;
  const queue = new WakeQueue({
    store: view,
    audit: s.audit,
    budget,
    triggers: async () => [CI],
    selfSchedule: async () => ({ maxPending: opts.maxPending ?? 3, endsOn: '2026-12-31' }),
    estimateUsd: () => 1,
    newId: () => `w${++n}`,
    now: () => s.clock.t,
  });
  const warnings: string[] = [];
  const turns: WakeTurnInput[] = [];
  let inflight = 0;
  let peak = 0;
  const settle = createWakeSettler({
    built: () => ({ view, audit: s.audit, act: { budget } }),
    withLock: async (fn) => ({ held: true, value: await fn() }),
    warn: (m) => warnings.push(m),
  });
  const missionOf = (input: WakeTurnInput) => input.sessionKey.split(':')[1] ?? '';
  const script = opts.script ?? (() => costing(0.4)({} as WakeTurnInput));
  const drain = createWakeDrain({
    view: () => view,
    queue: () => queue,
    turn: {
      runTurn: (input) => {
        turns.push(input);
        inflight += 1;
        peak = Math.max(peak, inflight);
        const events = script(missionOf(input), input);
        return (async function* () {
          try {
            yield* events;
          } finally {
            inflight -= 1;
          }
        })();
      },
    },
    settle,
    now: () => s.clock.t,
    ...(opts.maxConcurrent !== undefined ? { maxConcurrent: opts.maxConcurrent } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.abortGraceMs !== undefined ? { abortGraceMs: opts.abortGraceMs } : {}),
    signal: new AbortController().signal,
    warn: (m) => warnings.push(m),
  });
  const event = (missionId: string, reason: string) =>
    queue.enqueue({
      missionId,
      source: 'event',
      reason,
      trigger: CI,
      eventRef: `git:ci_failed:${missionId}:${reason}`,
    });
  /** One tick: claim (the tick holds the write lock), start the detached turns, let them finish. */
  const tick = async (advance = TICK) => {
    s.clock.t += advance;
    (await drain.claimDue())();
    await drain.idle();
  };
  /** One tick that starts the turns and does NOT wait for them (a hung turn never finishes). */
  const tickNoWait = async (advance = TICK) => {
    s.clock.t += advance;
    (await drain.claimDue())();
    await new Promise((r) => setTimeout(r, 0));
  };
  const wakersOf = (from = 0) => new Set(turns.slice(from).map(missionOf));
  return {
    ...s,
    store,
    view,
    queue,
    budget,
    drain,
    missions,
    event,
    tick,
    tickNoWait,
    turns,
    warnings,
    wakersOf,
    peak: () => peak,
  };
}

describe('ten missions: inside every cap', () => {
  // One day (288 ticks) runs in the default suite; the 7 day run needs `ETHOS_SLOW=1`.
  const SLOW = process.env.ETHOS_SLOW === '1';
  const cases: Array<[string, number, boolean]> = [
    ['one day', 1, true],
    ['a week (ETHOS_SLOW=1)', 7, SLOW],
  ];
  for (const [label, days, enabled] of cases) {
    it.skipIf(!enabled)(
      `${label}: never exceeds maxConcurrent turns, the per-mission day cap, maxUsdPerDay or max_pending`,
      () => weekRun(days),
      120_000,
    );
  }

  async function weekRun(days: number) {
    const DAY_CAP = 6;
    const GLOBAL_CAP = 20;
    const MAX_PENDING = 3;
    const r = rig({
      caps: { dayUsd: DAY_CAP, globalDayUsd: GLOBAL_CAP },
      maxPending: MAX_PENDING,
    });
    const ticks = (days * DAY_MS) / TICK;
    let seen = 0;
    let refused = 0;
    for (let i = 0; i < ticks; i++) {
      // Every two hours each mission (staggered) schedules a self wake and a CI event arrives.
      for (const [k, id] of r.missions.entries()) {
        if (i % 24 !== k) continue;
        const at = new Date(r.clock.t + 20 * MIN).toISOString();
        const res = await r.queue.enqueue({
          missionId: id,
          source: 'self',
          reason: `check ${i}`,
          at,
        });
        if (!res.ok) refused += 1;
        await r.event(id, `ci ${i}`);
        const waiting = (await r.queue.pending(id, { includeNotDue: true })).filter(
          (p) => p.source === 'self',
        ).length;
        expect(waiting).toBeLessThanOrEqual(MAX_PENDING);
      }
      await r.tick();
      expect(r.peak()).toBeLessThanOrEqual(MAX_CONCURRENT_WAKE_TURNS);
      if (i % 288 === 287) {
        // End of a simulated day: nothing may exceed the caps (spent counts what was spent, held what is held).
        const byDay = new Map<string, number>();
        for (const id of r.missions) {
          const perMission = new Map<string, number>();
          for (const x of r.store.listReservations(id)) {
            // An expired hold counts nothing (`MissionReservation.state`); a spent one counts what was spent.
            const live = x.state === 'held' && Date.parse(x.expiresAt) > r.clock.t;
            const used = x.state === 'spent' ? (x.spentUsd ?? 0) : live ? x.reservedUsd : 0;
            perMission.set(x.day, (perMission.get(x.day) ?? 0) + used);
            byDay.set(x.day, (byDay.get(x.day) ?? 0) + used);
          }
          for (const used of perMission.values()) expect(used).toBeLessThanOrEqual(DAY_CAP + 1e-6);
        }
        for (const used of byDay.values()) expect(used).toBeLessThanOrEqual(GLOBAL_CAP + 1e-6);
        seen += 1;
      }
    }
    expect(seen).toBe(days);
    expect(r.turns.length).toBeGreaterThan(0);
    // The caps bit: some schedules were refused for budget, and every mission was still served.
    const refusedWakes = r.missions
      .flatMap((id) => r.store.listEvents(id))
      .filter((e) => e.kind === 'wakeup' && JSON.parse(e.payloadJson).state === 'refused').length;
    expect(refused + refusedWakes).toBeGreaterThan(0);
    expect(r.wakersOf().size).toBe(10);
    expect(r.store.listMissions({ state: 'active' })).toHaveLength(10);
  }
});

describe('a stuck mission does not delay the others', () => {
  /** m1 and m2 hang; every other mission's turn finishes at once. */
  const hanging = (stuck: string[]) => (m: string) =>
    stuck.includes(m)
      ? (async function* () {
          await new Promise<void>(() => {});
          yield { type: 'done' } as WakeTurnEvent;
        })()
      : costing(0.1)({} as WakeTurnInput);

  it('fires the others within two ticks while two missions hold both slots', async () => {
    const r = rig({ script: hanging(['m1', 'm2']) });
    for (const id of r.missions) await r.event(id, 'go');
    await r.tickNoWait(0); // m1 and m2 are claimed first and hang: both slots are taken
    expect(r.wakersOf()).toEqual(new Set(['m1', 'm2']));
    await r.tickNoWait();
    await r.tickNoWait();
    const others = new Set(r.missions.slice(2));
    const fired = r.wakersOf(2);
    // Two ticks later (one tick past the stall threshold) the next two missions have run.
    expect([...fired].some((m) => others.has(m))).toBe(true);
    expect(fired.size).toBeGreaterThanOrEqual(2);
  });

  it('serves all eight other missions within a handful of ticks, never waiting on the 10 minute timeout', async () => {
    const r = rig({ script: hanging(['m1', 'm2']) });
    for (const id of r.missions) await r.event(id, 'go');
    for (let i = 0; i < 6; i++) await r.tickNoWait(i === 0 ? 0 : TICK);
    expect(r.wakersOf().size).toBe(10);
  });

  it('a mission with several wakes holds one slot, not both', async () => {
    const r = rig({ script: hanging(['m1']) });
    await r.event('m1', 'a');
    await r.event('m1', 'b');
    await r.event('m2', 'c');
    await r.tickNoWait(0);
    await r.tickNoWait(1000); // 1 s later: m1's first turn still holds a slot; its second wake must wait
    const m1Turns = r.turns.filter((t) => t.sessionKey.startsWith('mission:m1:'));
    expect(m1Turns).toHaveLength(1);
    expect(r.wakersOf().has('m2')).toBe(true);
  });

  it('settles the hold when the 10 minute timeout fires even if the turn ignores the abort', async () => {
    const r = rig({
      script: hanging(['m1', 'm2']),
      timeoutMs: 1,
      abortGraceMs: 1,
      maxConcurrent: 1,
    });
    await r.event('m1', 'a');
    await r.event('m3', 'b');
    await r.tickNoWait(0);
    // Settled at no less than the hold: the money may be gone (`compose-missions-wake-drain.ts` runOne).
    await vi.waitFor(() =>
      expect(r.store.listReservations('m1').filter((x) => x.state === 'spent')).toHaveLength(1),
    );
    // The abandoned turn still ignores the abort and counts against the cap until it ends or stalls:
    // m3 runs once it has stalled (`WAKE_STALL_MS`), not before.
    await r.tickNoWait(1000);
    expect(r.wakersOf().has('m3')).toBe(false);
    await r.tickNoWait(WAKE_STALL_MS);
    expect(r.wakersOf().has('m3')).toBe(true);
  });

  it('does not claim a mission again while its timed-out turn is still alive', async () => {
    const r = rig({ script: hanging(['m1']), timeoutMs: 1, abortGraceMs: 1 });
    await r.event('m1', 'a');
    await r.tickNoWait(0);
    // Timed out, grace over, hold settled: the turn itself still lives.
    await vi.waitFor(() =>
      expect(r.store.listReservations('m1').filter((x) => x.state === 'spent')).toHaveLength(1),
    );
    await r.event('m1', 'b');
    await r.tickNoWait(WAKE_STALL_MS + 1000); // stalled: not counted against the cap, still alive
    await r.tickNoWait(TICK);
    expect(r.turns.filter((t) => t.sessionKey.startsWith('mission:m1:'))).toHaveLength(1);
    expect(r.peak()).toBeLessThanOrEqual(MAX_CONCURRENT_WAKE_TURNS * STALLED_CEILING_FACTOR);
  });

  it('never has more than 4 turns in flight with six hanging missions, and reaches 4', async () => {
    const r = rig({ n: 6, script: hanging(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) });
    for (const id of r.missions) await r.event(id, 'go');
    for (let i = 0; i < 8; i++) await r.tickNoWait(i === 0 ? 0 : TICK);
    expect(r.peak()).toBe(MAX_CONCURRENT_WAKE_TURNS * STALLED_CEILING_FACTOR);
    expect(r.turns).toHaveLength(MAX_CONCURRENT_WAKE_TURNS * STALLED_CEILING_FACTOR);
  });
});

describe('a steady stream of wakes does not starve the quiet missions', () => {
  it('rotates the claim order: with one slot, a mission that always has a wake does not win every tick', async () => {
    const r = rig({ maxConcurrent: 1, script: () => costing(0.01)({} as WakeTurnInput) });
    for (const id of r.missions) await r.event(id, 'first');
    for (let i = 0; i < 10; i++) {
      await r.event('m1', `again ${i}`); // m1 is first in store order and never runs dry
      await r.tick();
    }
    expect(r.wakersOf().size).toBe(10);
  });
});

describe('the budget market is wired into buildActParts', () => {
  const caps = { dayUsd: 100, globalDayUsd: 100 };
  function parts() {
    const r = rig({ n: 3, caps });
    const view = createMissionStoreView(r.store);
    const charters = {
      load: async () => ({ grant: { spend: { usd_per_day: caps.dayUsd } } }) as MissionCharter,
    };
    const constitution = async (): Promise<Constitution> => ({
      missions: { enabled: true, maxLevel: 4, maxUsdPerDay: caps.globalDayUsd },
    });
    const act = buildActParts({
      store: createMissionLedgerView(r.store),
      view,
      audit: r.audit,
      // `machine`, `briefs` and `goals` are read only by the bridge, which needs `codingAgents` (absent here).
      machine: createMissionStateMachine({ store: r.store, audit: r.audit }).machine,
      charters: charters as never,
      constitution,
      defaultSandboxProvider: async () => undefined,
      briefs: {} as never,
      goals: {} as never,
      estimateUsd: () => 1,
      onStale: () => {},
      tokens: { tokenFor: async () => null },
      gitExec: undefined,
      now: () => new Date(r.clock.t),
    });
    return { r, act };
  }
  const capOf = async (b: MissionBudget, id: string): Promise<number> => {
    const out = await b.reserve({ missionId: id, actor: 'system', usd: 100.5, ttlMs: 1000 });
    if (out.ok) throw new Error('expected a refusal');
    return out.capUsd;
  };

  it('gives the mission with more progress per dollar the higher day cap', async () => {
    const { r, act } = parts();
    r.store.insertVersion({
      missionId: 'm1',
      versionId: 'v0',
      ordinal: 0,
      title: 'v0',
      doneWhenMd: 'it works',
    });
    r.store.setVersionState('m1', 'v0', 'achieved');
    for (const [i, id] of ['m1', 'm1'].entries()) {
      r.store.insertMilestone({
        id: `ms${i}`,
        missionId: id,
        versionId: 'v0',
        ordinal: i,
        scopeJson: '{}',
      });
      r.store.setMilestoneState(`ms${i}`, 'passed');
    }
    const c1 = await capOf(act.budget, 'm1');
    const c2 = await capOf(act.budget, 'm2');
    expect(c1).toBeGreaterThan(c2);
    expect(c2).toBeGreaterThanOrEqual(10 - 1e-6); // the 10% floor of maxUsdPerDay
    expect(c1).toBeLessThan(100); // no mission gets the whole day
  });

  it('counts spent reservations: equal progress, the cheaper mission gets the higher cap', async () => {
    const { r, act } = parts();
    for (const id of ['m1', 'm2']) {
      r.store.insertBacklogItem({
        id: `b-${id}`,
        missionId: id,
        sourceKind: 'owner',
        title: 't',
        bodyMd: 'x',
        kind: 'other',
        rank: 1,
      });
      r.store.setBacklogState(`b-${id}`, 'done');
    }
    const held = await act.budget.reserve({
      id: 'spent-m2',
      missionId: 'm2',
      actor: 'system',
      usd: 5,
      ttlMs: 60_000,
    });
    if (!held.ok) throw new Error('reserve refused');
    act.budget.settle('spent-m2', 5, 'system');
    expect(await capOf(act.budget, 'm1')).toBeGreaterThan(await capOf(act.budget, 'm2'));
  });

  it('leaves a paused mission out of the market', async () => {
    const { r, act } = parts();
    const before = await act.budget.shares();
    expect(before.size).toBe(3);
    const { machine } = createMissionStateMachine({ store: r.store, audit: r.audit });
    machine.transition(
      'm3',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'away' } },
      'web:admin',
    );
    const after = await act.budget.shares();
    expect([...after.keys()].sort()).toEqual(['m1', 'm2']);
  });
});
