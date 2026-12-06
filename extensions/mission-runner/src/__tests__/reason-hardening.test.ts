import type { Constitution, MissionActor, MissionPauseCode } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { isOwnerActor } from '../actor';
import { checkCharterAgainstConstitution, parseCharter } from '../charter';
import { MAX_REASON_CHARS } from '../state-machine';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

const MODEL: MissionActor = 'mission:m1';
type Setup = ReturnType<typeof runnerSetup>;
const row = (s: Setup) => {
  const m = s.store.getMission('m1');
  if (m === null) throw new Error('missing');
  return m;
};
const pause = (code: MissionPauseCode, message = 'm') => ({
  state: 'paused' as const,
  pausedReason: { code, message },
});
const started = async (over: Record<string, unknown> = {}) => {
  const s = runnerSetup();
  await s.activate(yamlOf(charterDoc({ id: 'm1', ...over })), 'm1');
  return s;
};

describe('SF-5 / Q8: every reason-only change needs an actor that could leave the code', () => {
  it('a rewritten message on the same code is refused for a model, allowed for the owner', async () => {
    const s = await started();
    s.machine.transition('m1', pause('owner_paused', 'do not resume until audit done'), OWNER.id);
    const n = s.store.events.length;
    expect(() =>
      s.machine.transition(
        'm1',
        { pausedReason: { code: 'owner_paused', message: 'ok to resume any time' } },
        MODEL,
      ),
    ).toThrow('owner_required');
    expect(row(s).pausedReason).toBe('do not resume until audit done');
    expect(s.store.events.length).toBe(n);
    s.machine.transition(
      'm1',
      { pausedReason: { code: 'owner_paused', message: 'revised by the owner' } },
      OWNER.id,
    );
    expect(row(s).pausedReason).toBe('revised by the owner');
  });

  it('a lateral or upward relabel of a charter pause is refused, so an owner title edit cannot auto-resume it', async () => {
    const s = await started({ mode: 'yolo' });
    s.machine.transition('m1', pause('yolo_not_allowed'), 'system');
    for (const code of [
      'charter_changed_outside_service',
      'reassign_pending',
      'owner_paused',
    ] as const) {
      expect(() =>
        s.machine.transition('m1', { pausedReason: { code, message: 'x' } }, MODEL),
      ).toThrow('owner_required');
      expect(() =>
        s.machine.transition('m1', { pausedReason: { code, message: 'x' } }, 'system'),
      ).toThrow('owner_required');
    }
    expect(row(s).pausedReasonCode).toBe('yolo_not_allowed');
  });

  it('a pause with no code is left only by an owner; system and model cannot resume or relabel it', async () => {
    const s = await started();
    s.store.updateMission('m1', { state: 'paused', pausedReason: null, pausedReasonCode: null });
    expect(() => s.machine.transition('m1', { state: 'active' }, MODEL)).toThrow('owner_required');
    expect(() => s.machine.transition('m1', { state: 'active' }, 'system')).toThrow(
      'owner_required',
    );
    expect(() =>
      s.machine.transition(
        'm1',
        { pausedReason: { code: 'missions_disabled', message: 'x' } },
        'system',
      ),
    ).toThrow('owner_required');
    expect((await s.runner.tick()).missions).toEqual([]);
    expect(row(s).state).toBe('paused');
  });

  it('the kill switch pause is still resumed by system and refused for a model', async () => {
    const s = await started();
    s.setConstitution({ missions: { enabled: false } });
    await s.runner.tick();
    expect(row(s).pausedReasonCode).toBe('missions_disabled');
    expect(() => s.machine.transition('m1', { state: 'active' }, MODEL)).toThrow('owner_required');
    expect(s.machine.transition('m1', { state: 'active' }, 'system').state).toBe('active');
  });
});

describe('N1: pause and stop messages', () => {
  it('are cut to 500 characters and must be strings', async () => {
    const s = await started();
    s.machine.transition('m1', pause('owner_paused', 'M'.repeat(70 * 1024)), MODEL);
    expect(row(s).pausedReason?.length).toBe(MAX_REASON_CHARS);
    const ev = s.store.events.at(-1);
    expect(ev?.kind).toBe('state_changed');
    expect(ev?.payloadJson.length).toBeLessThan(2000);
    expect(JSON.parse(ev?.payloadJson ?? '{}').state).toEqual({ from: 'active', to: 'paused' });

    const t = await started();
    const n = t.store.events.length;
    expect(() =>
      t.machine.transition(
        'm1',
        { state: 'paused', pausedReason: { code: 'owner_paused', message: { a: 1 } as never } },
        MODEL,
      ),
    ).toThrow('invalid_reason_message');
    expect(() =>
      t.machine.transition(
        'm1',
        { state: 'stopped', stopReason: { code: 'owner_stopped', message: 5 as never } },
        OWNER.id,
      ),
    ).toThrow('invalid_reason_message');
    expect(t.store.events.length).toBe(n);
    expect(row(t).state).toBe('active');
  });

  it('a long stop message is cut too', async () => {
    const s = await started();
    s.machine.transition(
      'm1',
      { state: 'stopped', stopReason: { code: 'owner_stopped', message: 'S'.repeat(9000) } },
      OWNER.id,
    );
    expect(row(s).stopReason?.length).toBe(MAX_REASON_CHARS);
  });
});

describe('N2 / N3: types are validated before any event', () => {
  it('a bad actor, state or column type throws with no event and no write', async () => {
    const s = await started();
    const n = s.store.events.length;
    const before = JSON.stringify(row(s));
    expect(() =>
      s.machine.transition('m1', { level: 0 }, ['cli'] as unknown as MissionActor),
    ).toThrow('invalid_actor');
    expect(() => s.machine.transition('m1', { state: 'bogus' as never }, OWNER.id)).toThrow(
      'invalid_state',
    );
    expect(() =>
      s.charterPort.applyCharter('m1', {
        actor: OWNER.id,
        level: 0,
        mode: 'standard',
        expectedRowSha: row(s).charterSha256,
        columns: { personalityId: 'engineer', title: null as never, charterSha256: 'z' },
      }),
    ).toThrow('invalid_column');
    expect(() =>
      s.charterPort.applyCharter('m1', {
        actor: OWNER.id,
        level: 0,
        mode: 'standard',
        expectedRowSha: row(s).charterSha256,
        columns: { personalityId: 'engineer', title: 't', charterSha256: 'z', grantVersion: 0.5 },
      }),
    ).toThrow('invalid_column');
    expect(s.store.events.length).toBe(n);
    expect(JSON.stringify(row(s))).toBe(before);
  });

  it('isOwnerActor takes only a real string id (Q10)', () => {
    expect(isOwnerActor({ id: ['cli'] as unknown as MissionActor })).toBe(false);
    expect(isOwnerActor({ id: { toString: () => 'cli' } as unknown as MissionActor })).toBe(false);
    expect(isOwnerActor({ id: 'cli' })).toBe(true);
  });
});

describe('N9: onErrorFailures is read-only and reported per tick', () => {
  it('cannot be assigned from outside, and the tick result carries its own count', async () => {
    const s = await started();
    expect(Reflect.set(s.runner, 'onErrorFailures', 99)).toBe(false);
    expect(s.runner.onErrorFailures).toBe(0);
    expect((await s.runner.tick()).onErrorFailures).toBe(0);
  });
});

describe('N10: an absent spend grant counts as 0 against the ceiling', () => {
  it('a negative ceiling flags a charter with no spend; with the default ceiling nothing changes', () => {
    const parsed = parseCharter(yamlOf(charterDoc({ id: 'm1' })));
    if (!parsed.ok) throw new Error('fixture invalid');
    const tight: Constitution = { missions: { enabled: true, allowYolo: true, maxUsdPerDay: -1 } };
    expect(checkCharterAgainstConstitution(parsed.charter, tight).map((i) => i.code)).toContain(
      'spend_above_ceiling',
    );
    const open: Constitution = { missions: { enabled: true, allowYolo: true, maxUsdPerDay: 100 } };
    expect(checkCharterAgainstConstitution(parsed.charter, open)).toEqual([]);
  });
});
