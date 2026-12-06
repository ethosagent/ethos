import { describe, expect, it } from 'vitest';
import { acceptanceWith, OWNER } from './fixtures';
import { l0Yaml, runnerSetup } from './runner-fixtures';

describe('MissionRunner.tick', () => {
  it('missions.enabled false: tick does nothing and writes one paused event per active mission', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    await s.activate(l0Yaml('m2'), 'm2');
    s.addAdopted('m1', 'i1', 'idea');
    const before = s.store.events.length;
    s.setConstitution({ missions: { enabled: false } });
    await s.runner.tick();
    await s.runner.tick();
    const added = s.store.events.slice(before);
    expect(added).toHaveLength(2);
    for (const e of added) {
      expect(e.kind).toBe('fyi');
      expect(e.actor).toBe('system');
      expect(JSON.parse(e.payloadJson)).toMatchObject({
        paused: true,
        reason: 'missions_disabled',
      });
    }
    expect(s.store.getMission('m1')).toMatchObject({
      state: 'paused',
      pausedReason: 'missions_disabled',
    });
    expect(s.goalCalls).toHaveLength(0);
  });

  it('a charter that no longer validates pauses the mission', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: acceptanceWith(() => {}), actor: OWNER });
    s.store.updateMission('auth-flow-local', { state: 'active' });
    s.setConstitution({
      missions: { enabled: true, allowYolo: false, maxLevel: 4, maxUsdPerDay: 100 },
    });
    await s.runner.tick();
    const m = s.store.getMission('auth-flow-local');
    expect(m?.state).toBe('paused');
    expect(m?.pausedReason).toContain('yolo_not_allowed');
  });

  it('ticks only active missions; a valid charter stays active', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: l0Yaml('m1'), actor: OWNER });
    const before = s.store.events.length;
    await s.runner.tick();
    expect(s.store.events.length).toBe(before);
    s.store.updateMission('m1', { state: 'active' });
    await s.runner.tick();
    expect(s.store.getMission('m1')?.state).toBe('active');
  });
});

describe('MissionRunner.transition', () => {
  it('appends the audit event before it moves the row, and names the actor', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: l0Yaml('m1'), actor: OWNER });
    const order: string[] = [];
    const realAppend = s.audit.append.bind(s.audit);
    s.audit.append = (i) => {
      order.push(`event:${i.kind}`);
      return realAppend(i);
    };
    const realUpdate = s.store.updateMission.bind(s.store);
    s.store.updateMission = (id, p) => {
      order.push('update');
      return realUpdate(id, p);
    };
    s.runner.transition('m1', { state: 'active' }, 'web:admin');
    expect(order).toEqual(['event:fyi', 'update']);
    s.runner.transition('m1', { level: 1, mode: 'yolo' }, 'web:admin');
    const kinds = s.store.events.map((e) => e.kind);
    expect(kinds).toContain('level_changed');
    expect(kinds).toContain('mode_changed');
    expect(s.store.getMission('m1')).toMatchObject({ level: 1, mode: 'yolo' });
  });
});
