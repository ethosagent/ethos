// P1 (think-act design): the owner's activation sha signs v0, so `MissionVersions.advance` locks v0
// with no question. Enforcer: `MissionVersions.advance` (the activation lookup), plus the
// `charter_sha256` key `MissionStateMachine` writes on the draft to active `state_changed` event.
// A charter that moved after activation is not signed, so the existing question path runs.

import { describe, expect, it } from 'vitest';
import { type World, world } from './question-fixtures';
import { V0 } from './version-fixtures';

const v0Only = [V0];

function lockedEvent(w: World) {
  return w.h.store.listEvents('m1').find((e) => e.kind === 'version_locked');
}

describe('v0 locks on the activation sha', () => {
  it('the draft to active event carries the charter sha it activated', () => {
    const w = world('standard', { versions: v0Only, activator: 'cli' });
    const activation = w.h.store
      .listEvents('m1')
      .find((e) => e.kind === 'state_changed' && e.payloadJson.includes('"active"'));
    expect(JSON.parse(activation?.payloadJson ?? '{}')).toMatchObject({
      state: { from: 'draft', to: 'active' },
      charter_sha256: w.h.mission().charterSha256,
    });
  });

  it('standard: v0 is locked by the activating owner (cli) with zero questions', async () => {
    const w = world('standard', { versions: v0Only, activator: 'cli' });
    const res = await w.versions.advance(w.h.mission(), w.c);
    expect(res).toEqual({ locked: 'v0' });
    const events = w.h.store.listEvents('m1');
    const activation = events.find(
      (e) => e.kind === 'state_changed' && e.payloadJson.includes('"charter_sha256"'),
    );
    const locked = lockedEvent(w);
    expect(locked?.actor).toBe('cli');
    expect(JSON.parse(locked?.payloadJson ?? '{}')).toMatchObject({
      version_id: 'v0',
      by: 'activation',
      signed_event_id: activation?.id,
    });
    expect(w.h.store.getVersion('m1', 'v0')).toMatchObject({
      state: 'locked',
      scopeDecidedBy: 'activation',
    });
    expect(events.some((e) => e.kind === 'question')).toBe(false);
    expect(w.questions.open('m1')).toEqual([]);
  });

  it('YOLO: v0 is locked by mission:auto with zero questions', async () => {
    const w = world('yolo', { versions: v0Only, activator: 'cli' });
    expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
    expect(lockedEvent(w)?.actor).toBe('mission:auto');
    expect(w.questions.open('m1')).toEqual([]);
  });

  it('a charter edited after activation is not signed: standard asks', async () => {
    const w = world('standard', { versions: v0Only, activator: 'cli' });
    w.h.store.updateMission('m1', { charterSha256: 'b'.repeat(64) });
    const res = await w.versions.advance(w.h.mission(), w.c);
    expect(res).toEqual({ asked: 'v0' });
    expect(lockedEvent(w)).toBeUndefined();
    expect(w.questions.open('m1')).toHaveLength(1);
  });

  it('a done_when changed under the activation sha is not signed: standard asks, never a silent stall (review 3, L1)', async () => {
    const w = world('standard', { versions: [{ id: 'v0', done_when: 'something else' }] });
    w.h.store.insertVersion({
      missionId: 'm1',
      versionId: 'v0',
      ordinal: 0,
      title: 'v0',
      doneWhenMd: 'works',
    });
    expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ asked: 'v0' });
    expect(lockedEvent(w)).toBeUndefined();
    expect(w.questions.open('m1')).toHaveLength(1);
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('draft');
  });

  it('a done_when changed under the activation sha: YOLO decides it itself, by auto, not by the activation', async () => {
    const w = world('yolo', { versions: [{ id: 'v0', done_when: 'something else' }] });
    w.h.store.insertVersion({
      missionId: 'm1',
      versionId: 'v0',
      ordinal: 0,
      title: 'v0',
      doneWhenMd: 'works',
    });
    expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
    expect(w.h.store.getVersion('m1', 'v0')).toMatchObject({ scopeDecidedBy: 'auto' });
  });
});
