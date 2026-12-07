// Task 4.1: version scope approval by level. Owner approval at level 3 and below, 24 hours of silence
// is consent at level 4, the mission decides at once under YOLO. Level 4 is unreachable while
// `MAX_AVAILABLE_LEVEL` is 1, so the silence rule is tested through the `maxAvailableLevel` seam of
// `MissionVersionsDeps` and an injected clock. Enforcer: `MissionVersions.scope`.

import type { Mission, MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { versionWorld } from './version-fixtures';

const OWNER: MissionActor = 'web:admin';
const HOUR = 3_600_000;
const at = (level: 0 | 1 | 2 | 3 | 4, m: Mission): Mission => ({ ...m, level });

describe('MissionVersions.scope', () => {
  it('level 3 and below: asks the owner and waits, however long it takes', async () => {
    const w = versionWorld('standard', { versionsDeps: { maxAvailableLevel: 4 } });
    const m = at(3, w.h.mission());
    expect(await w.versions.scope(m, 'v1')).toEqual({ ok: false, code: 'awaiting_owner' });
    w.clock.now = new Date(Date.now() + 48 * HOUR);
    expect(await w.versions.scope(m, 'v1')).toEqual({ ok: false, code: 'awaiting_owner' });
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
    expect(w.questions.open('m1')).toHaveLength(1);
  });

  it('an owner yes scopes the version and records who approved', async () => {
    const w = versionWorld('standard');
    const m = w.h.mission();
    await w.versions.scope(m, 'v1');
    await w.questions.decide({
      questionId: w.questions.open('m1')[0]?.id ?? '',
      option: 0,
      actor: OWNER,
    });
    const r = await w.versions.scope(m, 'v1');
    expect(r).toMatchObject({ ok: true, by: 'owner' });
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('scoped');
    const e = w.h.store.listEvents('m1').filter((x) => x.kind === 'version_scoped');
    expect(e).toHaveLength(1);
    expect(JSON.parse(e[0]?.payloadJson ?? '{}')).toMatchObject({ version_id: 'v1', by: 'owner' });
    // Scoping again does not write a second event.
    await w.versions.scope(m, 'v1');
    expect(w.h.store.listEvents('m1').filter((x) => x.kind === 'version_scoped')).toHaveLength(1);
  });

  it('level 4: 23 hours of silence is not consent, 24 hours is', async () => {
    const w = versionWorld('standard', { versionsDeps: { maxAvailableLevel: 4 } });
    const m = at(4, w.h.mission());
    expect(await w.versions.scope(m, 'v1')).toEqual({ ok: false, code: 'awaiting_owner' });
    w.clock.now = new Date(Date.now() + 23 * HOUR);
    expect(await w.versions.scope(m, 'v1')).toEqual({ ok: false, code: 'awaiting_owner' });
    w.clock.now = new Date(Date.now() + 25 * HOUR);
    const r = await w.versions.scope(m, 'v1');
    expect(r).toMatchObject({ ok: true, by: 'silence' });
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('scoped');
    const e = w.h.store.listEvents('m1').find((x) => x.kind === 'version_scoped');
    expect(e?.actor).toBe('system');
    expect(JSON.parse(e?.payloadJson ?? '{}')).toMatchObject({ by: 'silence' });
  });

  it('level 4 silence is unreachable while the level cap is 1', async () => {
    const w = versionWorld('standard');
    const m = at(4, w.h.mission());
    await w.versions.scope(m, 'v1');
    w.clock.now = new Date(Date.now() + 72 * HOUR);
    expect(await w.versions.scope(m, 'v1')).toEqual({ ok: false, code: 'awaiting_owner' });
  });

  it('level 4: an owner no beats the clock', async () => {
    const w = versionWorld('standard', { versionsDeps: { maxAvailableLevel: 4 } });
    const m = at(4, w.h.mission());
    await w.versions.scope(m, 'v1');
    await w.questions.decide({
      questionId: w.questions.open('m1')[0]?.id ?? '',
      option: 1,
      actor: OWNER,
    });
    w.clock.now = new Date(Date.now() + 48 * HOUR);
    expect(await w.versions.scope(m, 'v1')).toEqual({ ok: false, code: 'declined' });
  });

  it('YOLO: scoped at once as mission:auto with no question', async () => {
    const w = versionWorld('yolo');
    const r = await w.versions.scope(w.h.mission(), 'v1');
    expect(r).toMatchObject({ ok: true, by: 'auto' });
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('scoped');
    const events = w.h.store.listEvents('m1');
    expect(events.find((x) => x.kind === 'version_scoped')?.actor).toBe('mission:auto');
    expect(events.some((x) => x.kind === 'question')).toBe(false);
    expect(w.questions.open('m1')).toEqual([]);
  });
});
