import { describe, expect, it } from 'vitest';
import { activation, OWNER } from './fixtures';
import { l0Yaml, runnerSetup } from './runner-fixtures';

const kinds = (s: ReturnType<typeof runnerSetup>, kind: string, mission?: string) =>
  s.store.events.filter(
    (e) => e.kind === kind && (mission === undefined || e.missionId === mission),
  );

describe('tick isolation', () => {
  it('one mission throwing does not stop the others; it reports through onError', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    await s.activate(l0Yaml('m2'), 'm2');
    s.addAdopted('m2', 'i2', 'ok');
    const orig = s.service.revalidate.bind(s.service);
    s.service.revalidate = async (id, c) => {
      if (id === 'm1') throw new Error('boom');
      return orig(id, c);
    };
    const r = await s.runner.tick();
    expect(r.missions.find((m) => m.id === 'm1')?.outcome).toBe('error');
    expect(r.missions.find((m) => m.id === 'm2')?.outcome).toBe('shadow');
    expect(kinds(s, 'would_build', 'm2')).toHaveLength(1);
    expect(s.errors).toHaveLength(1);
    expect(s.errors[0]?.missionId).toBe('m1');
    expect(String(s.errors[0]?.err)).toContain('boom');
  });
});

describe('tick overlap', () => {
  it('a concurrent tick returns the in-flight one and runs once', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 't');
    const a = s.runner.tick();
    const b = s.runner.tick();
    expect(b).toBe(a);
    await a;
    expect(kinds(s, 'would_build')).toHaveLength(1);
    const c = s.runner.tick();
    expect(c).not.toBe(a);
    await c;
  });

  it('a tick that throws frees the slot for the next one', async () => {
    const s = runnerSetup();
    const real = s.runner;
    (real as unknown as { deps: { constitution: () => Promise<never> } }).deps.constitution =
      async () => {
        throw new Error('constitution unreadable');
      };
    await expect(s.runner.tick()).rejects.toThrow('constitution unreadable');
    await expect(s.runner.tick()).rejects.toThrow('constitution unreadable');
  });
});

describe('auto-resume after the kill switch', () => {
  it('re-enabling resumes missions paused by missions_disabled and ticks them the same tick', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 't');
    s.setConstitution({ missions: { enabled: false } });
    await s.runner.tick();
    expect(s.store.getMission('m1')?.pausedReasonCode).toBe('missions_disabled');
    s.setConstitution({
      missions: { enabled: true, allowYolo: true, maxLevel: 4, maxUsdPerDay: 100 },
    });
    const r = await s.runner.tick();
    expect(s.store.getMission('m1')).toMatchObject({ state: 'active', pausedReasonCode: null });
    expect(r.missions.find((m) => m.id === 'm1')?.outcome).toBe('shadow');
    expect(kinds(s, 'would_build')).toHaveLength(1);
    const resume = kinds(s, 'state_changed').at(-1);
    expect(resume?.actor).toBe('system');
  });

  it('an owner pause is never auto-resumed', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 't');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'vacation' } },
      OWNER.id,
    );
    await s.runner.tick();
    await s.runner.tick();
    expect(s.store.getMission('m1')?.state).toBe('paused');
    expect(kinds(s, 'would_build')).toHaveLength(0);
  });

  it('a mission still disabled stays paused while missions are off', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.setConstitution({ missions: { enabled: false } });
    await s.runner.tick();
    await s.runner.tick();
    expect(s.store.getMission('m1')?.state).toBe('paused');
  });
});

describe('what a tick touches', () => {
  it('adopted items on a draft mission and on a paused mission produce no would_build', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: l0Yaml('draft1'), actor: OWNER });
    await s.activate(l0Yaml('paused1'), 'paused1');
    s.machine.transition(
      'paused1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'x' } },
      OWNER.id,
    );
    s.addAdopted('draft1', 'i1', 't');
    s.addAdopted('paused1', 'i2', 't');
    await s.runner.tick();
    expect(kinds(s, 'would_build')).toHaveLength(0);
  });

  it('kill switch off: revalidate is never called', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    let calls = 0;
    const orig = s.service.revalidate.bind(s.service);
    s.service.revalidate = async (id, c) => {
      calls++;
      return orig(id, c);
    };
    s.setConstitution({ missions: { enabled: false } });
    await s.runner.tick();
    expect(calls).toBe(0);
  });

  it('level 1 and up writes no shadow events', async () => {
    const s = runnerSetup();
    await s.service.save({
      yaml: l0Yaml('m1').replace('level: 0', 'level: 1'),
      actor: OWNER,
    });
    s.machine.transition('m1', activation(s, 'm1'), OWNER.id);
    s.addAdopted('m1', 'i1', 't');
    const r = await s.runner.tick();
    expect(r.missions[0]?.outcome).toBe('idle');
    expect(kinds(s, 'would_build')).toHaveLength(0);
    expect(kinds(s, 'would_ship')).toHaveLength(0);
  });

  it('reads the constitution once per tick and hands that snapshot to revalidate', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    await s.activate(l0Yaml('m2'), 'm2');
    let reads = 0;
    const deps = (s.runner as unknown as { deps: { constitution: () => Promise<unknown> } }).deps;
    const real = deps.constitution;
    deps.constitution = async () => {
      reads++;
      return real();
    };
    const seen: unknown[] = [];
    const orig = s.service.revalidate.bind(s.service);
    s.service.revalidate = async (id, c) => {
      seen.push(c);
      return orig(id, c);
    };
    await s.runner.tick();
    expect(reads).toBe(1);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeDefined();
    expect(seen[0]).toBe(seen[1]);
  });
});
