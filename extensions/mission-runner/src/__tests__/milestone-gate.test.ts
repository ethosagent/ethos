// Task 4.3: milestone N+1 gets no goals until milestone N has passed. Enforcer:
// `MissionMilestones.start` (it takes no milestone id: it can only start the lowest milestone that
// has not passed). Also pins that a parked milestone blocks only its own version's later
// milestones, not the rest of the mission.

import { describe, expect, it } from 'vitest';
import { milestoneWorld } from './milestone-fixtures';

describe('MissionMilestones.start', () => {
  it('creates goals for milestone 0 only, and none for 1 while 0 is not passed', async () => {
    const w = milestoneWorld('standard');
    const m = w.h.mission();
    expect(await w.milestones.start(m, 'v0')).toMatchObject({ ok: true, ordinal: 0 });
    expect(await w.milestones.start(m, 'v0')).toEqual({ ok: false, code: 'busy' });
    expect(w.goalCalls.map((c) => c.milestoneId)).toHaveLength(1);
    const states = w.h.store.listMilestones('m1', 'v0').map((x) => x.state);
    expect(states).toEqual(['running', 'pending', 'pending']);
  });

  it('starts milestone 1 once 0 has passed', async () => {
    const w = milestoneWorld('standard');
    const m = w.h.mission();
    const first = await w.milestones.start(m, 'v0');
    if (!first.ok) throw new Error('start failed');
    expect(await w.milestones.validate(m, first.milestoneId)).toMatchObject({ outcome: 'passed' });
    expect(await w.milestones.start(m, 'v0')).toMatchObject({ ok: true, ordinal: 1 });
    expect(w.goalCalls).toHaveLength(2);
  });

  it('refuses while the version spec is not locked', async () => {
    const w = milestoneWorld('standard');
    w.h.store.setVersionState('m1', 'v0', 'draft');
    expect(await w.milestones.start(w.h.mission(), 'v0')).toEqual({
      ok: false,
      code: 'version_not_locked',
    });
    expect(w.goalCalls).toHaveLength(0);
  });

  it('a parked milestone blocks the next one, and the rest of the mission carries on', async () => {
    const w = milestoneWorld('standard');
    const m = w.h.mission();
    const first = await w.milestones.start(m, 'v0');
    if (!first.ok) throw new Error('start failed');
    w.evidence.next = { touched: ['src/a.ts'], passed: false, findings: ['no'], summaryMd: '' };
    await w.milestones.validate(m, first.milestoneId);
    await w.milestones.validate(m, first.milestoneId);
    expect(w.h.store.listMilestones('m1', 'v0')[0]?.state).toBe('parked');
    expect(await w.milestones.start(m, 'v0')).toEqual({ ok: false, code: 'blocked' });
    expect(w.goalCalls).toHaveLength(2);
    // Other work is untouched: the mission is still active and can adopt other items.
    w.addAdopted('other');
    expect(w.h.mission().state).toBe(m.state);
    expect(w.h.store.listBacklog('m1').find((b) => b.id === 'other')?.state).toBe('adopted');
  });
});
