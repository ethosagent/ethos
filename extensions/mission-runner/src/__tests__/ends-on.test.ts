// Review S3: `stop.ends_on` is enforced. Once today (in the charter's zone, else the host's) is past
// it, an active or paused mission becomes `ended` as `system` with stop code `stop_condition`.

import { describe, expect, it } from 'vitest';
import { MissionRunner } from '../runner';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { realSetup } from './real-fixtures';

async function setup(opts: { endsOn: string; timezone?: string; hostZone?: string }) {
  const s = realSetup();
  const saved = await s.service.save({
    yaml: yamlOf(
      charterDoc({
        id: 'm1',
        level: 0,
        stop: { ends_on: opts.endsOn },
        ...(opts.timezone ? { cadence: { timezone: opts.timezone } } : {}),
      }),
    ),
    actor: OWNER,
  });
  if (!saved.ok) throw new Error(saved.message);
  s.machine.transition(
    'm1',
    { state: 'active', expectedCharterSha256: s.row().charterSha256 },
    OWNER.id,
  );
  const clock = { now: new Date('2026-12-10T12:00:00Z') };
  const errors: unknown[] = [];
  const runner = new MissionRunner({
    store: s.view,
    machine: s.machine,
    audit: s.audit,
    charters: s.service,
    constitution: async () => ({ missions: { enabled: true, maxLevel: 4, maxUsdPerDay: 100 } }),
    goals: { create: async () => ({ id: 'g' }) },
    estimateUsd: () => 1,
    onError: (_m, err) => errors.push(err),
    now: () => clock.now,
    timeZone: () => opts.hostZone ?? 'UTC',
  });
  return { ...s, runner, clock, errors };
}

describe('stop.ends_on', () => {
  it('ends an active mission once its end day has passed', async () => {
    const s = await setup({ endsOn: '2026-12-09' });
    const res = await s.runner.tick();
    expect(res.missions).toEqual([{ id: 'm1', outcome: 'ended' }]);
    expect(s.row()).toMatchObject({ state: 'ended', stopReasonCode: 'stop_condition' });
    const moved = s.store
      .listEvents('m1')
      .filter((e) => e.kind === 'state_changed')
      .at(-1);
    expect(moved?.actor).toBe('system');
    // Terminal: the next tick has nothing to do.
    expect((await s.runner.tick()).missions).toEqual([]);
  });

  it('the end day itself is still a live day', async () => {
    const s = await setup({ endsOn: '2026-12-10' });
    expect((await s.runner.tick()).missions[0]?.outcome).toBe('shadow');
    expect(s.row().state).toBe('active');
    s.clock.now = new Date('2026-12-11T00:30:00Z');
    expect((await s.runner.tick()).missions[0]?.outcome).toBe('ended');
  });

  it('ends a paused mission too', async () => {
    const s = await setup({ endsOn: '2026-12-09' });
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'away' } },
      OWNER.id,
    );
    const res = await s.runner.tick();
    expect(res.missions).toEqual([{ id: 'm1', outcome: 'ended' }]);
    expect(s.row()).toMatchObject({
      state: 'ended',
      stopReasonCode: 'stop_condition',
      pausedReasonCode: null,
    });
  });

  it('reads the day in the charter timezone, else the host zone', async () => {
    // 2026-12-10T12:00Z is already the 11th in Auckland and still the 10th in Los Angeles.
    const auckland = await setup({ endsOn: '2026-12-10', timezone: 'Pacific/Auckland' });
    expect((await auckland.runner.tick()).missions[0]?.outcome).toBe('ended');
    const la = await setup({ endsOn: '2026-12-10', timezone: 'America/Los_Angeles' });
    expect((await la.runner.tick()).missions[0]?.outcome).toBe('shadow');
    const host = await setup({ endsOn: '2026-12-10', hostZone: 'Pacific/Auckland' });
    expect((await host.runner.tick()).missions[0]?.outcome).toBe('ended');
  });

  it('does nothing while missions are disabled (the kill switch owns that tick)', async () => {
    const s = await setup({ endsOn: '2026-12-09' });
    const off = new MissionRunner({
      store: s.view,
      machine: s.machine,
      audit: s.audit,
      charters: s.service,
      constitution: async () => ({ missions: { enabled: false } }),
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {},
      now: () => s.clock.now,
    });
    await off.tick();
    expect(s.row().state).toBe('paused');
  });
});
