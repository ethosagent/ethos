import type { MissionWakeTrigger } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { WakeQueue } from '../act/wake-queue';
import { createMissionStateMachine } from '../state-machine';
import { createMissionStoreView } from '../store-view';
import { fyis, ledgerSetup, ROOMY } from './ledger-fixtures';

const CI: MissionWakeTrigger = { kind: 'git', event: 'ci_failed' };
const SHA = 'a'.repeat(40);

function setup(opts: { listed?: MissionWakeTrigger[]; caps?: typeof ROOMY; activate?: boolean }) {
  const s = ledgerSetup({ caps: opts.caps ?? ROOMY });
  if (opts.activate !== false) {
    const { machine } = createMissionStateMachine({ store: s.store, audit: s.audit });
    machine.transition(
      'm1',
      { state: 'active', expectedCharterSha256: 'a'.repeat(64) },
      'web:admin',
    );
  }
  let n = 0;
  const listed = opts.listed ?? [CI];
  const queue = new WakeQueue({
    store: createMissionStoreView(s.store),
    audit: s.audit,
    budget: s.budget,
    triggers: async (id) => (id === 'm1' ? listed : null),
    estimateUsd: () => 1,
    newId: () => `w${++n}`,
    // The store's clock: `claim` judges a hold live by it, so a hold made at T0 is live at T0.
    now: () => s.clock.t,
  });
  const wakeEvents = () =>
    s.store
      .listEvents('m1')
      .filter((e) => e.kind === 'wakeup')
      .map((e) => JSON.parse(e.payloadJson) as Record<string, unknown>);
  return { ...s, queue, wakeEvents };
}

const req = (over: Record<string, unknown> = {}) => ({
  missionId: 'm1',
  source: 'event' as const,
  reason: 'git ci_failed',
  trigger: CI,
  eventRef: `git:ci_failed:${SHA}`,
  ...over,
});

describe('WakeQueue.enqueue dedupe (MSN-006)', () => {
  it('a replayed event ref answers the first wake without reading the mission events', async () => {
    const s = setup({});
    const first = await s.queue.enqueue(req());
    let scans = 0;
    const real = s.store.listEvents.bind(s.store);
    s.store.listEvents = (...a: Parameters<typeof real>) => {
      scans++;
      return real(...a);
    };
    const again = await s.queue.enqueue(req());
    expect(again).toEqual({ ok: true, wakeupId: 'w1', duplicate: true });
    expect(first).toEqual({ ok: true, wakeupId: 'w1', duplicate: false });
    expect(scans).toBe(0);
  });
});

describe('WakeQueue.enqueue', () => {
  it('records a pending wake with its reason and event_ref', async () => {
    const { queue, wakeEvents } = setup({});
    const r = await queue.enqueue(req());
    expect(r).toEqual({ ok: true, wakeupId: 'w1', duplicate: false });
    expect(wakeEvents()).toEqual([
      expect.objectContaining({
        state: 'pending',
        wakeupId: 'w1',
        source: 'event',
        reason: 'git ci_failed',
        eventRef: `git:ci_failed:${SHA}`,
      }),
    ]);
  });

  it('a repeated event_ref is not queued twice', async () => {
    const { queue, wakeEvents } = setup({});
    await queue.enqueue(req());
    expect(await queue.enqueue(req())).toEqual({ ok: true, wakeupId: 'w1', duplicate: true });
    expect(wakeEvents()).toHaveLength(1);
  });

  it('refuses an unknown mission, an inactive mission and a trigger the charter does not list', async () => {
    const live = setup({});
    expect(await live.queue.enqueue(req({ missionId: 'nope' }))).toEqual({
      ok: false,
      code: 'mission_not_found',
    });
    expect(
      await live.queue.enqueue(req({ trigger: { kind: 'git', event: 'deploy_failed' } })),
    ).toEqual({ ok: false, code: 'event_not_in_charter' });
    expect(live.wakeEvents()).toHaveLength(0);
    const draft = setup({ activate: false });
    expect(await draft.queue.enqueue(req())).toEqual({ ok: false, code: 'mission_not_active' });
    expect(draft.wakeEvents()).toHaveLength(0);
  });
});

describe('WakeQueue.claim', () => {
  it('reserves budget first, then records the wake as fired with its reason', async () => {
    const { queue, store, wakeEvents } = setup({});
    await queue.enqueue(req());
    const c = await queue.claim('m1', 'w1', 'system');
    expect(c).toMatchObject({ ok: true, wakeupId: 'w1' });
    expect(store.listReservations('m1')).toHaveLength(1);
    const events = wakeEvents();
    expect(events.at(-1)).toMatchObject({
      state: 'fired',
      wakeupId: 'w1',
      reason: 'git ci_failed',
      source: 'event',
    });
    expect(events.at(-1)?.reservationId).toBe(store.listReservations('m1')[0]?.id);
  });

  it('marks the wake refused when the reservation fails, and starts nothing', async () => {
    const { queue, store, wakeEvents } = setup({ caps: { dayUsd: 0, globalDayUsd: 1000 } });
    await queue.enqueue(req());
    const c = await queue.claim('m1', 'w1', 'system');
    expect(c).toMatchObject({ ok: false, code: 'refused' });
    expect(store.listReservations('m1')).toHaveLength(0);
    expect(wakeEvents().at(-1)).toMatchObject({ state: 'refused', wakeupId: 'w1' });
    expect(fyis(store, 'budget_refused')).toHaveLength(1);
    expect((await queue.recent('m1'))[0]).toMatchObject({ state: 'refused', refusal: 'day_cap' });
  });

  it('settles a wake once: a second claim fires nothing and reserves nothing', async () => {
    const { queue, store } = setup({});
    await queue.enqueue(req());
    await queue.claim('m1', 'w1', 'system');
    expect(await queue.claim('m1', 'w1', 'system')).toMatchObject({
      ok: false,
      code: 'already_settled',
    });
    expect(store.listReservations('m1')).toHaveLength(1);
  });

  it('a crash after the reservation is settled as fired once on retry, never left waiting', async () => {
    const { queue, budget, store, wakeEvents } = setup({});
    await queue.enqueue(req());
    // The first claim reserved `wake:w1` and died before it appended `fired`.
    const held = await budget.reserve({
      id: 'wake:w1',
      missionId: 'm1',
      actor: 'system',
      usd: 1,
      ttlMs: 60_000,
    });
    expect(held.ok).toBe(true);
    expect((await queue.pending('m1')).map((w) => w.wakeupId)).toEqual(['w1']);
    expect(await queue.claim('m1', 'w1', 'system')).toMatchObject({
      ok: true,
      wakeupId: 'w1',
      reservationId: 'wake:w1',
    });
    expect(wakeEvents().filter((e) => e.state === 'fired')).toHaveLength(1);
    expect(store.listReservations('m1')).toHaveLength(1);
    expect(await queue.pending('m1')).toEqual([]);
    expect(await queue.claim('m1', 'w1', 'system')).toMatchObject({
      ok: false,
      code: 'already_settled',
    });
    expect(wakeEvents().filter((e) => e.state === 'fired')).toHaveLength(1);
  });

  it('an error that is not a duplicate hold propagates and is never reported as already_settled', async () => {
    const s = setup({});
    await s.queue.enqueue(req());
    const queue = new WakeQueue({
      store: createMissionStoreView(s.store),
      audit: s.audit,
      budget: {
        reserve: async () => {
          throw new Error('invalid_caps');
        },
        release: () => null,
      },
      triggers: async () => [CI],
      estimateUsd: () => 1,
    });
    await expect(queue.claim('m1', 'w1', 'system')).rejects.toThrow('invalid_caps');
    expect(s.wakeEvents().filter((e) => e.state !== 'pending')).toEqual([]);
  });

  it('answers not_found for a wake that was never queued', async () => {
    const { queue } = setup({});
    expect(await queue.claim('m1', 'zzz', 'system')).toMatchObject({
      ok: false,
      code: 'not_found',
    });
  });

  it('recent shows each wake once, newest first, in its latest state, with its reason', async () => {
    const { queue } = setup({});
    await queue.enqueue(req({ eventRef: 'git:ci_failed:1', reason: 'first' }));
    await queue.enqueue(req({ eventRef: 'git:ci_failed:2', reason: 'second' }));
    await queue.claim('m1', 'w1', 'system');
    expect((await queue.recent('m1')).map((w) => [w.wakeupId, w.state, w.reason])).toEqual([
      ['w2', 'pending', 'second'],
      ['w1', 'fired', 'first'],
    ]);
  });

  it('lists pending wakes oldest first and drops the settled ones', async () => {
    const { queue } = setup({});
    await queue.enqueue(req({ eventRef: 'git:ci_failed:1' }));
    await queue.enqueue(req({ eventRef: 'git:ci_failed:2' }));
    await queue.claim('m1', 'w1', 'system');
    expect((await queue.pending('m1')).map((w) => w.wakeupId)).toEqual(['w2']);
  });
});
