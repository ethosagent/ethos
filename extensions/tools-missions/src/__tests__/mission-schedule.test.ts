// Task 4.7: `mission_schedule` queues a later wake for the calling mission, inside the charter's
// `self_schedule.max_pending`, before `stop.ends_on`, and only when the budget reservation holds.
import type { Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type RunTaintLink, withRunTaint } from '../../../../packages/core/src/scoped/run-taint';
import { createMissionScheduleTool, type MissionSchedulePort } from '../schedule';
import { ctx } from './fixtures';

const NOW = Date.parse('2027-01-10T12:00:00Z');

function setup(
  over: {
    maxPending?: number;
    endsOn?: string;
    pending?: number;
    reserve?: Awaited<ReturnType<MissionSchedulePort['reserve']>>;
    enqueue?: Awaited<ReturnType<MissionSchedulePort['enqueue']>>;
    mission?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const queued: Array<{ missionId: string; at: string; reason: string }> = [];
  const released: string[] = [];
  const port: MissionSchedulePort = {
    async limits() {
      return { maxPending: over.maxPending ?? 3, endsOn: over.endsOn ?? '2027-01-15' };
    },
    async pendingCount() {
      return over.pending ?? 0;
    },
    async reserve() {
      calls.push('reserve');
      return over.reserve ?? { ok: true, holdId: 'hold-1' };
    },
    async release(id) {
      released.push(id);
    },
    async enqueue(input) {
      calls.push('enqueue');
      queued.push(input);
      return over.enqueue ?? { ok: true, wakeupId: 'w1' };
    },
  };
  const tool = createMissionScheduleTool({
    schedule: port,
    resolveMission: async () => (over.mission === false ? null : { missionId: 'habit-coach' }),
    now: () => NOW,
  }) as Tool;
  return { tool, calls, queued, released };
}

const args = (at = '2027-01-12T09:00:00Z') => ({ at, reason: 'check the deploy' });

describe('mission_schedule', () => {
  it('queues a wake with the reason when every cap holds', async () => {
    const s = setup();
    const r = await s.tool.execute(args(), ctx());
    expect(r.ok).toBe(true);
    expect(s.queued).toEqual([
      { missionId: 'habit-coach', at: '2027-01-12T09:00:00.000Z', reason: 'check the deploy' },
    ]);
  });

  it('refuses past max_pending and queues nothing', async () => {
    const s = setup({ maxPending: 3, pending: 3 });
    const r = await s.tool.execute(args(), ctx());
    expect(r).toMatchObject({ ok: false, code: 'not_available', error: 'max_pending' });
    expect(s.calls).toEqual([]);
  });

  it('refuses past ends_on and queues nothing', async () => {
    const s = setup({ endsOn: '2027-01-15' });
    const r = await s.tool.execute(args('2027-01-16T00:00:00Z'), ctx());
    expect(r).toMatchObject({ ok: false, code: 'not_available', error: 'past_ends_on' });
    expect(s.calls).toEqual([]);
  });

  it('refuses when the budget reservation fails, and queues nothing', async () => {
    const s = setup({ reserve: { ok: false, code: 'daily_cap' } });
    const r = await s.tool.execute(args(), ctx());
    expect(r).toMatchObject({ ok: false, code: 'not_available', error: 'budget_refused' });
    expect(s.calls).toEqual(['reserve']);
    expect(s.queued).toEqual([]);
  });

  it('releases the hold when the queue refuses', async () => {
    const s = setup({ enqueue: { ok: false, code: 'mission_not_active' } });
    const r = await s.tool.execute(args(), ctx());
    expect(r).toMatchObject({ ok: false, error: 'mission_not_active' });
    expect(s.released).toEqual(['hold-1']);
  });

  it('refuses a past or unreadable time, an empty reason and a missing mission', async () => {
    const s = setup();
    for (const a of [
      args('2027-01-09T00:00:00Z'),
      args('tomorrow'),
      { at: '2027-01-12T09:00:00Z', reason: '  ' },
    ]) {
      expect(await s.tool.execute(a, ctx())).toMatchObject({ ok: false, code: 'input_invalid' });
    }
    const none = setup({ mission: false });
    expect(await none.tool.execute(args(), ctx())).toMatchObject({
      ok: false,
      code: 'not_available',
    });
    expect(s.calls).toEqual([]);
  });

  it('refuses in a tainted run (second line; core refuses the call first)', async () => {
    const s = setup();
    const link: RunTaintLink = { state: { untrustedSeen: true }, open: true, mark() {} };
    const r = await withRunTaint(link, () => s.tool.execute(args(), ctx()));
    expect(r).toEqual({ ok: false, code: 'not_available', error: 'tainted_context' });
    expect(s.calls).toEqual([]);
  });
});
