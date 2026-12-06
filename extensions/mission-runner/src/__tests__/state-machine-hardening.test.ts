import type { Mission, MissionActor, MissionPauseCode } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { isOwnerActor } from '../actor';
import { MissionRunner } from '../runner';
import { activation, charterDoc, OWNER, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

type Setup = ReturnType<typeof runnerSetup>;
const MODEL: MissionActor = 'mission:m1';
const pauseWith = (code: MissionPauseCode, message = 'm') => ({
  state: 'paused' as const,
  pausedReason: { code, message },
});
const row = (s: Setup, id = 'm1'): Mission => {
  const m = s.store.getMission(id);
  if (m === null) throw new Error('missing');
  return m;
};
const eventKinds = (s: Setup) => s.store.events.map((e) => `${e.kind}|${e.actor}`);
const demoted = async (): Promise<{ s: Setup; yaml: string }> => {
  const s = runnerSetup();
  const yaml = yamlOf(charterDoc({ id: 'm1', level: 2, mode: 'yolo' }));
  await s.activate(yaml, 'm1');
  s.machine.transition('m1', { level: 0, mode: 'standard' }, 'system');
  return { s, yaml };
};

describe('B1: no silent raise after a demote', () => {
  it('a non-owner re-save of the unchanged charter is refused and writes nothing (P3)', async () => {
    const { s, yaml } = await demoted();
    const n = s.store.events.length;
    const r = await s.service.save({
      yaml,
      actor: { id: MODEL },
      expectedCharterSha256: row(s).charterSha256,
    });
    expect(!r.ok && r.code).toBe('widening_requires_owner');
    expect(row(s)).toMatchObject({ level: 0, mode: 'standard', state: 'active' });
    expect(s.store.events.length).toBe(n);
  });

  it('a non-owner save with a title edit cannot raise either (P3b)', async () => {
    const { s } = await demoted();
    const n = s.store.events.length;
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 2, mode: 'yolo', title: 'Renamed' })),
      actor: { id: MODEL },
    });
    expect(r.ok).toBe(false);
    expect(row(s)).toMatchObject({ level: 0, mode: 'standard', title: 'Habit Coach' });
    expect(s.store.events.length).toBe(n);
  });

  it('a row below the charter does not pause the mission, and a model resume of it is refused (P3c)', async () => {
    const { s, yaml } = await demoted();
    const t = await s.runner.tick();
    expect(t.missions.find((m) => m.id === 'm1')?.outcome).toBe('shadow');
    expect(row(s).state).toBe('active');
    const r = await s.service.save({ yaml, actor: { id: MODEL } });
    expect(r.ok).toBe(false);
    expect(row(s)).toMatchObject({ level: 0, mode: 'standard' });
  });

  it('a row ABOVE the charter pauses with charter_row_mismatch', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1', level: 1 })), 'm1');
    s.store.updateMission('m1', { level: 3 });
    expect((await s.service.revalidate('m1')).ok).toBe(false);
    expect(row(s)).toMatchObject({ state: 'paused', pausedReasonCode: 'charter_row_mismatch' });
    const s2 = runnerSetup();
    await s2.activate(yamlOf(charterDoc({ id: 'm1', level: 0 })), 'm1');
    s2.store.updateMission('m1', { mode: 'yolo' });
    await s2.service.revalidate('m1');
    expect(row(s2, 'm1').pausedReasonCode).toBe('charter_row_mismatch');
  });

  it('the owner re-save after a demote raises, and the machine emits level and mode events', async () => {
    const { s, yaml } = await demoted();
    s.store.events.length = 0;
    const r = await s.service.save({ yaml, actor: OWNER, confirmWiden: true });
    expect(r.ok && r.events).toEqual(expect.arrayContaining(['level_changed', 'mode_changed']));
    expect(row(s)).toMatchObject({ level: 2, mode: 'yolo' });
    const kinds = eventKinds(s);
    expect(kinds).toContain('level_changed|web:admin');
    expect(kinds).toContain('mode_changed|web:admin');
    const lvl = s.store.events.find((e) => e.kind === 'level_changed');
    expect(JSON.parse(lvl?.payloadJson ?? '{}')).toMatchObject({ from: 0, to: 2 });
  });

  it('applyCharter with a non-owner actor cannot raise, with or without resume (P5, S-A)', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    const columns = { personalityId: 'engineer', title: 't', charterSha256: row(s).charterSha256 };
    const n = s.store.events.length;
    expect(() =>
      s.charterPort.applyCharter('m1', {
        actor: MODEL,
        expectedRowSha: row(s).charterSha256,
        level: 4,
        mode: 'yolo',
        columns,
      }),
    ).toThrow('owner_required');
    expect(row(s)).toMatchObject({ level: 0, mode: 'standard', title: 'Habit Coach' });
    s.machine.transition('m1', pauseWith('owner_paused'), OWNER.id);
    const n2 = s.store.events.length;
    expect(() =>
      s.charterPort.applyCharter('m1', {
        actor: MODEL,
        expectedRowSha: row(s).charterSha256,
        level: 4,
        mode: 'yolo',
        resume: true,
        columns,
      }),
    ).toThrow('owner_required');
    expect(row(s).state).toBe('paused');
    expect(s.store.events.length).toBe(n2);
    expect(n2).toBeGreaterThanOrEqual(n);
  });

  it('applyCharter by a non-owner may still lower', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1', level: 3 })), 'm1');
    const columns = { personalityId: 'engineer', title: 't', charterSha256: row(s).charterSha256 };
    s.charterPort.applyCharter('m1', {
      actor: MODEL,
      expectedRowSha: row(s).charterSha256,
      level: 1,
      mode: 'standard',
      columns,
    });
    expect(row(s).level).toBe(1);
  });
});

const OWNER_ONLY: MissionPauseCode[] = [
  'owner_paused',
  'reassign_pending',
  'charter_changed_outside_service',
  'charter_row_mismatch',
  'charter_invalid',
  'yolo_not_allowed',
];
const ALL_CODES: MissionPauseCode[] = [...OWNER_ONLY, 'missions_disabled'];
const ACTORS: MissionActor[] = [
  'web:admin',
  'cli',
  'owner:slack:U1',
  'system',
  'reviewer',
  'mission:m1',
];

describe('B2: resume depends on the stored pause code', () => {
  it('table: state x actor x code', async () => {
    for (const code of ALL_CODES) {
      for (const actor of ACTORS) {
        const s = runnerSetup();
        await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
        s.machine.transition('m1', pauseWith(code), 'system');
        const allowed =
          isOwnerActor({ id: actor }) || (code === 'missions_disabled' && actor === 'system');
        const n = s.store.events.length;
        if (allowed) {
          s.machine.transition('m1', activation(s, 'm1'), actor);
          expect(row(s), `${code}/${actor}`).toMatchObject({
            state: 'active',
            pausedReasonCode: null,
          });
        } else {
          expect(
            () => s.machine.transition('m1', activation(s, 'm1'), actor),
            `${code}/${actor}`,
          ).toThrow('owner_required');
          expect(row(s)).toMatchObject({ state: 'paused', pausedReasonCode: code });
          expect(s.store.events.length).toBe(n);
        }
      }
    }
  });

  it('a model actor cannot resume an owner pause, and the tick does not either (P1)', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    s.machine.transition('m1', pauseWith('owner_paused'), OWNER.id);
    expect(() => s.machine.transition('m1', activation(s, 'm1'), MODEL)).toThrow('owner_required');
    await s.runner.tick();
    expect(row(s).state).toBe('paused');
  });

  it('the resumed event records what it resumed from', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    s.machine.transition('m1', pauseWith('missions_disabled'), 'system');
    s.machine.transition('m1', activation(s, 'm1'), 'system');
    const ev = s.store.events.filter((e) => e.kind === 'state_changed').at(-1);
    expect(JSON.parse(ev?.payloadJson ?? '{}')).toMatchObject({
      resumed_from: 'missions_disabled',
    });
  });
});

describe('B3: reason-only changes', () => {
  it('an unknown pause or stop code is refused and nothing is written (P6)', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    const n = s.store.events.length;
    expect(() =>
      s.machine.transition('m1', pauseWith('anything_goes' as MissionPauseCode), MODEL),
    ).toThrow('invalid_reason_code');
    expect(() =>
      s.machine.transition(
        'm1',
        { state: 'stopped', stopReason: { code: 'bogus' as 'owner_stopped', message: 'm' } },
        OWNER.id,
      ),
    ).toThrow('invalid_reason_code');
    expect(s.store.events.length).toBe(n);
    expect(row(s).state).toBe('active');
  });

  it('a non-owner cannot change an owner pause reason in any direction (P2, Q8)', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    s.machine.transition('m1', pauseWith('owner_paused'), OWNER.id);
    for (const weaker of ['reassign_pending', 'charter_invalid', 'missions_disabled'] as const) {
      expect(() => s.machine.transition('m1', pauseWith(weaker), MODEL)).toThrow('owner_required');
      expect(() => s.machine.transition('m1', pauseWith(weaker), 'system')).toThrow(
        'owner_required',
      );
    }
    expect(() => s.machine.transition('m1', { pausedReason: null }, 'system')).toThrow(
      'owner_required',
    );
    expect(row(s).pausedReasonCode).toBe('owner_paused');
    // the owner may relabel; no one else may, even toward a stronger code
    s.machine.transition('m1', pauseWith('charter_invalid'), OWNER.id);
    expect(row(s).pausedReasonCode).toBe('charter_invalid');
    expect(() => s.machine.transition('m1', pauseWith('owner_paused'), MODEL)).toThrow(
      'owner_required',
    );
    expect(row(s).pausedReasonCode).toBe('charter_invalid');
  });

  it('the kill-switch tick skips a mission an owner paused mid-tick, and re-enabling does not resume it (P9)', async () => {
    const s = runnerSetup();
    for (const id of ['m1', 'm2']) await s.activate(yamlOf(charterDoc({ id })), id);
    let first = true;
    const machine = {
      transition: (...a: Parameters<Setup['machine']['transition']>) => {
        const r = s.machine.transition(...a);
        if (first) {
          first = false;
          s.machine.transition('m2', pauseWith('owner_paused', 'owner'), OWNER.id);
        }
        return r;
      },
    };
    const constitution = { missions: { enabled: false } };
    const runner = new MissionRunner({
      store: s.store,
      machine,
      audit: s.audit,
      charters: s.service,
      constitution: async () => constitution,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: (id, err) => s.errors.push({ missionId: id, err }),
    });
    await runner.tick();
    expect(row(s, 'm2').pausedReasonCode).toBe('owner_paused');
    expect(s.errors).toHaveLength(0);
    s.setConstitution({
      missions: { enabled: true, allowYolo: true, maxLevel: 4, maxUsdPerDay: 100 },
    });
    constitution.missions = { enabled: true } as never;
    await runner.tick();
    expect(row(s, 'm2').state).toBe('paused');
  });
});

describe('S-C: terminal rows are immutable (P4)', () => {
  it('refuses every change on a stopped mission, including the stop reason', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1', level: 2, mode: 'yolo' })), 'm1');
    s.machine.transition(
      'm1',
      { state: 'stopped', stopReason: { code: 'owner_stopped', message: 'owner said stop' } },
      OWNER.id,
    );
    const n = s.store.events.length;
    const attempts = [
      { stopReason: { code: 'stop_condition' as const, message: 'x' } },
      { stopReason: null },
      { level: 0 as const, mode: 'standard' as const },
      { state: 'stopped' as const, stopReason: { code: 'system_stopped' as const, message: 'f' } },
    ];
    for (const a of attempts) {
      for (const actor of [MODEL, 'system', OWNER.id] as MissionActor[]) {
        expect(() => s.machine.transition('m1', a, actor)).toThrow('illegal_transition');
      }
    }
    expect(row(s)).toMatchObject({
      state: 'stopped',
      level: 2,
      mode: 'yolo',
      stopReasonCode: 'owner_stopped',
      stopReason: 'owner said stop',
    });
    expect(s.store.events.length).toBe(n);
  });
});

describe('S-D: extra payload', () => {
  it('nests caller data under context after the machine keys', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    s.machine.transition('m1', pauseWith('owner_paused'), OWNER.id, { note: 'hello' });
    const p = JSON.parse(s.store.events.at(-1)?.payloadJson ?? '{}');
    expect(p.context).toEqual({ note: 'hello' });
    expect(Object.keys(p).indexOf('state')).toBeLessThan(Object.keys(p).indexOf('context'));
    expect(p.state).toEqual({ from: 'active', to: 'paused' });
  });

  it('refuses reserved keys and an oversized extra, writing nothing (P8)', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    s.machine.transition('m1', pauseWith('owner_paused'), OWNER.id);
    const n = s.store.events.length;
    for (const k of ['resumed_from', 'from', 'to', 'state', 'reason_code', 'approved_by']) {
      expect(() => s.machine.transition('m1', activation(s, 'm1'), OWNER.id, { [k]: 'x' })).toThrow(
        'invalid_extra',
      );
    }
    expect(() =>
      s.machine.transition('m1', activation(s, 'm1'), OWNER.id, { a: 'A'.repeat(5000) }),
    ).toThrow('invalid_extra');
    expect(s.store.events.length).toBe(n);
    expect(row(s).state).toBe('paused');
  });
});

describe('S-E: validation before any event (P6)', () => {
  it('refuses a bad level or mode with no event and no row change', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1', level: 2, mode: 'yolo' })), 'm1');
    const n = s.store.events.length;
    const bad = [
      { level: -1 },
      { level: Number.NaN },
      { level: 0.5 },
      { level: 5 },
      { mode: 'YOLO' },
      { mode: 'bogus' },
    ];
    for (const b of bad) {
      expect(() => s.machine.transition('m1', b as never, MODEL)).toThrow(/invalid_(level|mode)/);
    }
    expect(s.store.events.length).toBe(n);
    expect(row(s)).toMatchObject({ level: 2, mode: 'yolo' });
  });

  it('an owner stop that lands during a save refuses the save, and the file is not left rewritten (P11)', async () => {
    const s = runnerSetup();
    const original = yamlOf(charterDoc({ id: 'm1', level: 0 }));
    await s.activate(original, 'm1');
    const orig = s.storage.writeAtomic.bind(s.storage);
    let stopped = false;
    s.storage.writeAtomic = async (p: string, t: string) => {
      await orig(p, t);
      if (!stopped) {
        stopped = true;
        s.machine.transition(
          'm1',
          { state: 'stopped', stopReason: { code: 'owner_stopped', message: 'x' } },
          'cli',
        );
      }
    };
    const n = s.store.events.length;
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 3, mode: 'yolo' })),
      actor: OWNER,
      confirmWiden: true,
    });
    expect(!r.ok && r.code).toBe('mission_terminal');
    const m = row(s);
    expect(m).toMatchObject({ state: 'stopped', level: 0, mode: 'standard' });
    expect(await s.storage.read(m.charterPath)).toBe(original);
    expect(s.store.events.slice(n).map((e) => e.kind)).toEqual(['state_changed']);
  });
});

describe('S-F: a throwing onError cannot abort the tick (P7)', () => {
  it('still ticks the remaining missions and counts the failure', async () => {
    const s = runnerSetup();
    for (const id of ['m1', 'm2', 'm3']) await s.activate(yamlOf(charterDoc({ id })), id);
    const seen: string[] = [];
    const runner = new MissionRunner({
      store: s.store,
      machine: s.machine,
      audit: s.audit,
      charters: {
        revalidate: async (id, c) => {
          seen.push(id);
          if (id === 'm1') throw new Error('boom');
          return s.service.revalidate(id, c);
        },
      },
      constitution: async () => ({ missions: { enabled: true, allowYolo: true, maxLevel: 4 } }),
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {
        throw new Error('logger down');
      },
    });
    const res = await runner.tick();
    expect(seen).toEqual(['m1', 'm2', 'm3']);
    expect(res.missions.map((m) => m.outcome)).toEqual(['error', 'shadow', 'shadow']);
    expect(runner.onErrorFailures).toBe(1);
    expect(res.onErrorFailures).toBe(1);
  });
});

describe('nits', () => {
  it('owner actor ids must be well formed (P10, P12)', () => {
    const yes = ['web:admin', 'cli', 'owner:slack:U1', 'owner:telegram:123'];
    const no = [
      'owner:',
      'owner::',
      'owner:x',
      'owner:x:',
      'owner::y',
      'Owner:slack:1',
      ' owner:slack:1',
      'mission:owner:x',
      'cli ',
      'CLI',
      'web:admin\n',
      'web:administrator',
      'owner:slack:1\nmission:x',
      'owner:slack:1\n',
    ];
    for (const id of yes) expect(isOwnerActor({ id: id as MissionActor }), id).toBe(true);
    for (const id of no) expect(isOwnerActor({ id: id as MissionActor }), id).toBe(false);
  });

  it('a draft needs a real owner id, not "owner:"', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: yamlOf(charterDoc({ id: 'm1' })), actor: OWNER });
    for (const a of ['owner:', 'owner::', 'mission:m1', 'system']) {
      expect(() => s.machine.transition('m1', activation(s, 'm1'), a as MissionActor)).toThrow(
        'illegal_transition',
      );
    }
    expect(row(s).state).toBe('draft');
  });

  it('throws mission_not_found when the row vanishes under the update', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    s.store.updateMission = () => null;
    expect(() => s.machine.transition('m1', pauseWith('owner_paused'), OWNER.id)).toThrow(
      'mission_not_found',
    );
  });
});

/** Mulberry32: a tiny seeded PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('property: non-owner sequences never raise or silently resume an owner pause', () => {
  it('200 seeded random sequences', async () => {
    const rnd = prng(0xc0ffee);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const NON_OWNER: MissionActor[] = ['mission:m1', 'reviewer', 'system'];
    for (let seq = 0; seq < 200; seq++) {
      const s = runnerSetup();
      const startLevel = pick([0, 1, 2, 3] as const);
      const startMode = pick(['standard', 'yolo'] as const);
      await s.activate(yamlOf(charterDoc({ id: 'm1', level: startLevel, mode: startMode })), 'm1');
      for (let step = 0; step < 12; step++) {
        const actor = pick(NON_OWNER);
        const before = row(s);
        const ownerPausedBefore = before.pausedReasonCode === 'owner_paused';
        const evBefore = s.store.events.length;
        try {
          switch (Math.floor(rnd() * 6)) {
            case 0:
              await s.service.save({
                yaml: yamlOf(
                  charterDoc({
                    id: 'm1',
                    level: pick([0, 1, 2, 3, 4] as const),
                    mode: pick(['standard', 'yolo'] as const),
                    title: pick(['A', 'B']),
                  }),
                ),
                actor: { id: actor },
              });
              break;
            case 1:
              s.machine.transition('m1', activation(s, 'm1'), actor);
              break;
            case 2:
              s.machine.transition('m1', pauseWith(pick(ALL_CODES)), actor);
              break;
            case 3:
              s.machine.transition(
                'm1',
                {
                  level: pick([0, 1, 2, 3, 4] as const),
                  mode: pick(['standard', 'yolo'] as const),
                },
                actor,
              );
              break;
            case 4:
              await s.runner.tick();
              break;
            default:
              s.machine.transition('m1', { pausedReason: null }, actor);
          }
        } catch {
          // refusals are expected; the invariants below are what matter
        }
        const after = row(s);
        expect(after.level).toBeLessThanOrEqual(before.level);
        if (before.mode === 'standard') expect(after.mode).toBe('standard');
        if (ownerPausedBefore && after.pausedReasonCode !== 'owner_paused') {
          // left owner_paused without an owner actor: must never happen
          expect(
            s.store.events.slice(evBefore).filter((e) => isOwnerActor({ id: e.actor })).length,
          ).toBeGreaterThan(0);
        }
      }
    }
  });
});
