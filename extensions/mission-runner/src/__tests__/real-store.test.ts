import type { MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { PAUSE_CODES, STOP_CODES } from '../state-machine';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { attempt, realSetup } from './real-fixtures';

const MODEL: MissionActor = 'mission:m1';

async function activeMission(level: 0 | 2 = 2) {
  const s = realSetup();
  const r = await s.service.save({
    yaml: yamlOf(charterDoc({ id: 'm1', level, mode: level === 2 ? 'yolo' : 'standard' })),
    actor: OWNER,
  });
  if (!r.ok) throw new Error(r.message);
  s.machine.transition(
    'm1',
    { state: 'active', expectedCharterSha256: s.row().charterSha256 },
    OWNER.id,
  );
  return s;
}

describe('Q1 / Q11: malformed values are refused before any event, on the real store', () => {
  it('bad level, mode, code, column and message types write no event and no row', async () => {
    const s = await activeMission();
    const before = s.store.listEvents('m1').length;
    const snapshot = JSON.stringify(s.row());
    const bad: Array<[string, () => unknown]> = [
      ['level -1', () => s.machine.transition('m1', { level: -1 as never }, MODEL)],
      ['level NaN', () => s.machine.transition('m1', { level: Number.NaN as never }, MODEL)],
      ['level 0.5', () => s.machine.transition('m1', { level: 0.5 as never }, MODEL)],
      ['level "0"', () => s.machine.transition('m1', { level: '0' as never }, MODEL)],
      ['mode YOLO', () => s.machine.transition('m1', { mode: 'YOLO' as never }, MODEL)],
      [
        'pause code',
        () =>
          s.machine.transition(
            'm1',
            { state: 'paused', pausedReason: { code: 'anything' as never, message: 'm' } },
            MODEL,
          ),
      ],
      [
        'pause code toString',
        () =>
          s.machine.transition(
            'm1',
            { state: 'paused', pausedReason: { code: 'toString' as never, message: 'm' } },
            MODEL,
          ),
      ],
      [
        'stop code hasOwnProperty',
        () =>
          s.machine.transition(
            'm1',
            { state: 'stopped', stopReason: { code: 'hasOwnProperty' as never, message: 'm' } },
            'cli',
          ),
      ],
      [
        'object message',
        () =>
          s.machine.transition(
            'm1',
            { state: 'paused', pausedReason: { code: 'owner_paused', message: { a: 1 } as never } },
            MODEL,
          ),
      ],
      [
        'array actor',
        () => s.machine.transition('m1', { level: 0 }, ['cli'] as unknown as MissionActor),
      ],
      [
        'null title column',
        () =>
          s.charterPort.applyCharter('m1', {
            actor: MODEL,
            level: 0,
            mode: 'standard',
            expectedRowSha: s.row().charterSha256,
            columns: { personalityId: 'engineer', title: null as never, charterSha256: 'z' },
          }),
      ],
    ];
    for (const [name, fn] of bad) {
      expect(attempt(fn), name).toMatch(/invalid_|owner_required/);
    }
    expect(s.store.listEvents('m1').length).toBe(before);
    expect(JSON.stringify(s.row())).toBe(snapshot);
  });

  it('an array actor cannot activate a draft by coercing to "cli" (Q11)', async () => {
    const s = realSetup();
    await s.service.save({ yaml: yamlOf(charterDoc({ id: 'm1' })), actor: OWNER });
    const sha = s.row().charterSha256;
    expect(
      attempt(() =>
        s.machine.transition('m1', { state: 'active', expectedCharterSha256: sha }, [
          'cli',
        ] as unknown as MissionActor),
      ),
    ).toMatch(/invalid_actor/);
    expect(s.row().state).toBe('draft');
  });
});

describe('N5: the CHECK code lists equal the runtime sets', () => {
  it('every runtime pause and stop code is accepted by the schema, and an unknown one is refused', async () => {
    const s = await activeMission();
    for (const code of Object.keys(PAUSE_CODES)) {
      expect(
        s.store.updateMission('m1', { pausedReasonCode: code as never })?.pausedReasonCode,
      ).toBe(code);
    }
    for (const code of Object.keys(STOP_CODES)) {
      expect(s.store.updateMission('m1', { stopReasonCode: code as never })?.stopReasonCode).toBe(
        code,
      );
    }
    expect(() =>
      s.store.updateMission('m1', { pausedReasonCode: 'anything_goes' as never }),
    ).toThrow();
    expect(() =>
      s.store.updateMission('m1', { stopReasonCode: 'anything_goes' as never }),
    ).toThrow();
  });
});

describe('N6 / Q10: a terminal row cannot be revived by anyone', () => {
  it('the machine, the charter port and the store all refuse; a stop reason cannot be rewritten', async () => {
    const s = await activeMission();
    s.machine.transition(
      'm1',
      { state: 'stopped', stopReason: { code: 'owner_stopped', message: 'owner said stop' } },
      OWNER.id,
    );
    expect(attempt(() => s.machine.transition('m1', { state: 'active' }, 'cli'))).toMatch(
      /terminal/,
    );
    expect(
      attempt(() =>
        s.machine.transition(
          'm1',
          { stopReason: { code: 'stop_condition', message: 'forged' } },
          MODEL,
        ),
      ),
    ).toMatch(/terminal/);
    expect(attempt(() => s.store.updateMission('m1', { state: 'active' }))).toMatch(/terminal/);
    expect(s.row()).toMatchObject({ state: 'stopped', stopReason: 'owner said stop' });
    const re = await s.service.save({ yaml: yamlOf(charterDoc({ id: 'm1' })), actor: OWNER });
    expect(!re.ok && re.code).toBe('mission_terminal');
  });
});

describe('Q7: the store view', () => {
  it('has no row update at run time, whatever key a caller computes', async () => {
    const s = await activeMission();
    expect('updateMission' in s.view).toBe(false);
    expect(Object.keys(s.view)).not.toContain('updateMission');
    expect(Reflect.get(s.view, 'update' + 'Mission')).toBeUndefined();
    expect(Reflect.get(s.view, 'append' + 'Event')).toBeUndefined();
    expect(Reflect.get(s.view, 'close')).toBeUndefined();
    expect(s.view.getMission('m1')?.id).toBe('m1');
    expect(s.view.listMissions({ state: 'active' }).map((m) => m.id)).toEqual(['m1']);
  });
});
