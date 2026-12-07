// Task 4.7b: a `self` wake carries a not-before `at`, is counted against the charter's
// `self_schedule.max_pending`, refused past `stop.ends_on` (in the charter's zone), and holds its
// budget ONCE: the hold made at schedule time (`wake:<id>`) is the one `claim` settles.
import { describe, expect, it } from 'vitest';
import { WakeQueue } from '../act/wake-queue';
import { createMissionStateMachine } from '../state-machine';
import { createMissionStoreView } from '../store-view';
import { ledgerSetup, ROOMY, T0 } from './ledger-fixtures';

type Limits = { maxPending: number; endsOn: string; timezone?: string } | null;

function setup(opts: { limits?: Limits; caps?: typeof ROOMY } = {}) {
  const s = ledgerSetup({ caps: opts.caps ?? ROOMY });
  const { machine } = createMissionStateMachine({ store: s.store, audit: s.audit });
  machine.transition('m1', { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'web:admin');
  let n = 0;
  let clock = T0;
  const limits: Limits =
    opts.limits === undefined ? { maxPending: 2, endsOn: '2026-12-31' } : opts.limits;
  const queue = new WakeQueue({
    store: createMissionStoreView(s.store),
    audit: s.audit,
    budget: s.budget,
    triggers: async () => [],
    selfSchedule: async () => limits,
    estimateUsd: () => 1,
    newId: () => `w${++n}`,
    now: () => clock,
  });
  return {
    ...s,
    queue,
    setNow: (t: number) => {
      clock = t;
    },
  };
}

const self = (at: string, over: Record<string, unknown> = {}) => ({
  missionId: 'm1',
  source: 'self' as const,
  reason: 'check the deploy',
  at,
  ...over,
});
const LATER = '2026-12-02T09:00:00.000Z';

describe('self wake: not before `at`', () => {
  it('pending and claim hand it out only once `at` has passed', async () => {
    const { queue, setNow } = setup();
    expect(await queue.enqueue(self(LATER))).toEqual({
      ok: true,
      wakeupId: 'w1',
      duplicate: false,
    });
    expect(await queue.pending('m1')).toEqual([]);
    expect(await queue.claim('m1', 'w1', 'system')).toMatchObject({ ok: false, code: 'not_due' });
    setNow(Date.parse(LATER));
    expect((await queue.pending('m1')).map((w) => w.wakeupId)).toEqual(['w1']);
    expect(await queue.claim('m1', 'w1', 'system')).toMatchObject({ ok: true, wakeupId: 'w1' });
  });
});

describe('self wake: charter limits', () => {
  it('refuses past max_pending and holds nothing for the refused call', async () => {
    const { queue, store } = setup();
    await queue.enqueue(self(LATER));
    await queue.enqueue(self(LATER));
    expect(await queue.enqueue(self(LATER))).toEqual({ ok: false, code: 'max_pending' });
    expect(store.listReservations('m1')).toHaveLength(2);
  });

  it('refuses a mission whose charter has no self_schedule', async () => {
    const { queue } = setup({ limits: null });
    expect(await queue.enqueue(self(LATER))).toEqual({
      ok: false,
      code: 'scheduling_not_enabled',
    });
  });

  it('compares ends_on in the charter timezone, not UTC', async () => {
    // 2026-12-31T20:00Z is already 2027-01-01 in Tokyo, and still 2026-12-31 in New York.
    const at = '2026-12-31T20:00:00.000Z';
    const tokyo = setup({
      limits: { maxPending: 2, endsOn: '2026-12-31', timezone: 'Asia/Tokyo' },
    });
    tokyo.setNow(Date.parse('2026-12-30T00:00:00Z')); // inside the 7-day horizon
    expect(await tokyo.queue.enqueue(self(at))).toEqual({ ok: false, code: 'past_ends_on' });
    const ny = setup({
      limits: { maxPending: 2, endsOn: '2026-12-31', timezone: 'America/New_York' },
    });
    ny.setNow(Date.parse('2026-12-30T00:00:00Z'));
    expect(await ny.queue.enqueue(self(at))).toMatchObject({ ok: true });
  });

  it('refuses when the budget refuses, and queues nothing', async () => {
    const { queue, store } = setup({ caps: { dayUsd: 0, globalDayUsd: 1000 } });
    expect(await queue.enqueue(self(LATER))).toEqual({ ok: false, code: 'budget_refused' });
    expect(await queue.recent('m1')).toEqual([]);
    expect(store.listReservations('m1')).toHaveLength(0);
  });
});

describe('self wake: one reservation', () => {
  it('a self wake that is claimed holds exactly one reservation, wake:<id>', async () => {
    const { queue, store, setNow } = setup();
    await queue.enqueue(self(LATER));
    expect(store.listReservations('m1').map((r) => r.id)).toEqual(['wake:w1']);
    setNow(Date.parse(LATER));
    const c = await queue.claim('m1', 'w1', 'system');
    expect(c).toMatchObject({ ok: true, reservationId: 'wake:w1' });
    expect(store.listReservations('m1')).toHaveLength(1);
  });
});
