import { describe, expect, it } from 'vitest';
import { acceptanceWith, activation, charterDoc, OWNER, yamlOf } from './fixtures';
import { l0Yaml, runnerSetup } from './runner-fixtures';

const events = (s: ReturnType<typeof runnerSetup>, kind: string) =>
  s.store.events.filter((e) => e.kind === kind);

describe('MissionStateMachine transition table', () => {
  it('ended and stopped are terminal: no transition leaves them, nothing is written', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.machine.transition('m1', { state: 'ended' }, 'system');
    const n = s.store.events.length;
    expect(() => s.machine.transition('m1', activation(s, 'm1'), 'system')).toThrow(
      'illegal_transition',
    );
    expect(() => s.machine.transition('m1', activation(s, 'm1'), OWNER.id)).toThrow(
      'illegal_transition',
    );
    expect(s.store.getMission('m1')?.state).toBe('ended');
    expect(s.store.events.length).toBe(n);
    await s.activate(l0Yaml('m2'), 'm2');
    s.machine.transition('m2', { state: 'stopped' }, OWNER.id);
    expect(() =>
      s.machine.transition('m2', { state: 'paused', pausedReason: why() }, 'system'),
    ).toThrow('illegal_transition');
  });

  it('draft to active needs an owner actor', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: l0Yaml('m1'), actor: OWNER });
    expect(() => s.machine.transition('m1', activation(s, 'm1'), 'system')).toThrow(
      'illegal_transition',
    );
    expect(() => s.machine.transition('m1', activation(s, 'm1'), 'mission:m1')).toThrow(
      'illegal_transition',
    );
    expect(s.store.getMission('m1')?.state).toBe('draft');
    s.machine.transition('m1', activation(s, 'm1'), OWNER.id);
    expect(s.store.getMission('m1')?.state).toBe('active');
  });

  it('stopping and ending are for the owner or the system', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    expect(() => s.machine.transition('m1', { state: 'stopped' }, 'reviewer')).toThrow(
      'illegal_transition',
    );
    s.machine.transition('m1', { state: 'ended' }, 'system');
    expect(s.store.getMission('m1')?.state).toBe('ended');
  });

  it('an unknown mission throws mission_not_found', () => {
    const s = runnerSetup();
    expect(() => s.machine.transition('nope', { state: 'ended' }, 'system')).toThrow(
      'mission_not_found',
    );
  });

  it('a plain transition can lower level and mode but never raise them', async () => {
    const s = runnerSetup();
    await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 2, mode: 'yolo' })),
      actor: OWNER,
    });
    expect(() => s.machine.transition('m1', { level: 4 }, OWNER.id)).toThrow('illegal_transition');
    s.machine.transition('m1', { level: 1, mode: 'standard' }, 'system');
    expect(s.store.getMission('m1')).toMatchObject({ level: 1, mode: 'standard' });
    expect(() => s.machine.transition('m1', { mode: 'yolo' }, OWNER.id)).toThrow(
      'illegal_transition',
    );
    expect(() => s.machine.transition('m1', { level: 2 }, 'system')).toThrow('illegal_transition');
    expect(s.store.getMission('m1')).toMatchObject({ level: 1, mode: 'standard' });
  });
});

const why = (code: 'owner_paused' | 'missions_disabled' = 'owner_paused', message = 'm') => ({
  code,
  message,
});

describe('MissionStateMachine reasons and events', () => {
  it('pausing records a state_changed event with the reason code, and the row carries code and message', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: why('owner_paused', 'vacation') },
      OWNER.id,
    );
    expect(s.store.getMission('m1')).toMatchObject({
      state: 'paused',
      pausedReason: 'vacation',
      pausedReasonCode: 'owner_paused',
    });
    const ev = events(s, 'state_changed').at(-1);
    expect(ev?.actor).toBe(OWNER.id);
    expect(JSON.parse(ev?.payloadJson ?? '{}')).toMatchObject({
      state: { from: 'active', to: 'paused' },
      reason_code: 'owner_paused',
    });
  });

  it('a weaker pause reason cannot replace an owner pause; an equal one is audited once', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: why('owner_paused', 'vacation') },
      OWNER.id,
    );
    const n = events(s, 'state_changed').length;
    expect(() =>
      s.machine.transition(
        'm1',
        { state: 'paused', pausedReason: why('missions_disabled', 'kill switch') },
        'system',
      ),
    ).toThrow('owner_required');
    expect(events(s, 'state_changed')).toHaveLength(n);
    expect(s.store.getMission('m1')?.pausedReasonCode).toBe('owner_paused');
    // a rewritten message is a reason-only change: refused for system, audited for the owner
    expect(() =>
      s.machine.transition(
        'm1',
        { state: 'paused', pausedReason: why('owner_paused', 'back monday') },
        'system',
      ),
    ).toThrow('owner_required');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: why('owner_paused', 'back monday') },
      OWNER.id,
    );
    expect(events(s, 'state_changed')).toHaveLength(n + 1);
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: why('owner_paused', 'back monday') },
      OWNER.id,
    );
    expect(events(s, 'state_changed')).toHaveLength(n + 1);
  });

  it('leaving paused clears the pause reason code and message', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.machine.transition('m1', { state: 'paused', pausedReason: why() }, OWNER.id);
    s.machine.transition('m1', activation(s, 'm1'), OWNER.id);
    expect(s.store.getMission('m1')).toMatchObject({
      state: 'active',
      pausedReason: null,
      pausedReasonCode: null,
    });
  });

  it('entering paused without a reason is refused', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    expect(() => s.machine.transition('m1', { state: 'paused' }, OWNER.id)).toThrow(
      'reason_required',
    );
    expect(s.store.getMission('m1')?.state).toBe('active');
  });

  it('ending records the stop reason code and message', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.machine.transition(
      'm1',
      { state: 'ended', stopReason: { code: 'stop_condition', message: 'ends_on reached' } },
      'system',
    );
    expect(s.store.getMission('m1')).toMatchObject({
      state: 'ended',
      stopReason: 'ends_on reached',
      stopReasonCode: 'stop_condition',
    });
  });

  it('writes the event first and the row in ONE update, and the caller cannot forge from/to', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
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
    s.machine.transition('m1', { state: 'paused', pausedReason: why(), level: 0 }, OWNER.id, {
      note: 'x',
    });
    expect(order).toEqual(['event:state_changed', 'update']);
    const payload = JSON.parse(events(s, 'state_changed').at(-1)?.payloadJson ?? '{}');
    expect(payload.state).toEqual({ from: 'active', to: 'paused' });
    expect(payload.context).toEqual({ note: 'x' });
    expect(() =>
      s.machine.transition('m1', activation(s, 'm1'), OWNER.id, { from: 'forged', to: 'forged' }),
    ).toThrow('invalid_extra');
  });

  it('level and mode events carry the real from and to, whatever extra says', async () => {
    const s = runnerSetup();
    await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 3, mode: 'yolo' })),
      actor: OWNER,
    });
    s.machine.transition('m1', { level: 1, mode: 'standard' }, 'system', {
      context_from: 'forged',
    });
    for (const kind of ['level_changed', 'mode_changed']) {
      const p = JSON.parse(events(s, kind).at(-1)?.payloadJson ?? '{}');
      expect(p.from).not.toBe('forged');
      expect(p.to).not.toBe('forged');
    }
  });
});

describe('MissionStateMachine.applyCharter', () => {
  it('a charter save writes state, level, mode and the other columns in one update', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: l0Yaml('m1'), actor: OWNER });
    let updates = 0;
    const real = s.store.updateMission.bind(s.store);
    s.store.updateMission = (id, p) => {
      updates++;
      return real(id, p);
    };
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', title: 'Renamed', level: 2, mode: 'yolo' })),
      actor: OWNER,
      confirmWiden: true,
    });
    expect(r.ok).toBe(true);
    expect(updates).toBe(1);
    expect(s.store.getMission('m1')).toMatchObject({ title: 'Renamed', level: 2, mode: 'yolo' });
  });

  it('an owner save is the path that raises level and mode; chat cannot raise it', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: l0Yaml('m1'), actor: OWNER });
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 3 })),
      actor: { id: 'mission:m1' },
      expectedCharterSha256: s.store.getMission('m1')?.charterSha256,
    });
    expect(!r.ok && r.code).toBe('widening_requires_owner');
    expect(s.store.getMission('m1')?.level).toBe(0);
  });
});

describe('revalidate pauses on row and charter divergence', () => {
  it('a row whose level is above the charter pauses with charter_row_mismatch', async () => {
    const s = runnerSetup();
    await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 2 })),
      actor: OWNER,
    });
    s.machine.transition('m1', activation(s, 'm1'), OWNER.id);
    s.store.updateMission('m1', { level: 3 });
    const r = await s.service.revalidate('m1');
    expect(r.ok).toBe(false);
    expect(s.store.getMission('m1')).toMatchObject({
      state: 'paused',
      pausedReasonCode: 'charter_row_mismatch',
    });
  });

  it('a yolo gate pause carries the yolo_not_allowed code and keeps the message', async () => {
    const s = runnerSetup();
    await s.service.save({ yaml: acceptanceWith(() => {}), actor: OWNER });
    s.machine.transition('auth-flow-local', activation(s, 'auth-flow-local'), OWNER.id);
    s.setConstitution({
      missions: { enabled: true, allowYolo: false, maxLevel: 4, maxUsdPerDay: 100 },
    });
    await s.service.revalidate('auth-flow-local');
    const m = s.store.getMission('auth-flow-local');
    expect(m?.pausedReasonCode).toBe('yolo_not_allowed');
    expect(m?.pausedReason).toContain('yolo_not_allowed');
  });
});

describe('charter save on a terminal mission', () => {
  it('is refused with mission_terminal and writes nothing', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.machine.transition('m1', { state: 'ended' }, 'system');
    const n = s.store.events.length;
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', title: 'Late edit' })),
      actor: OWNER,
    });
    expect(!r.ok && r.code).toBe('mission_terminal');
    expect(s.store.events.length).toBe(n);
    expect(s.store.getMission('m1')?.title).not.toBe('Late edit');
  });
});
