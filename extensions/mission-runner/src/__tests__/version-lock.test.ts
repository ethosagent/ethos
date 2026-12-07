// Task 4.1: `MissionVersions.lock` writes the version spec once, as canonical JSON plus its SHA-256.
// The first version (v0) needs the owner's sign-off in standard mode and is locked by `mission:auto`
// under YOLO. Enforcers: `MissionVersions.lock`, `specOf`, the store trigger
// `mission_versions_spec_locked`.

import type { MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../charter';
import { sha256 } from '../sha256';
import { v0World } from './version-fixtures';

const OWNER: MissionActor = 'web:admin';

describe('MissionVersions.lock', () => {
  it('writes canonical JSON and its SHA-256, once', async () => {
    const w = v0World('yolo');
    const first = await w.versions.lock(w.h.mission(), 'v0');
    const v = w.h.store.getVersion('m1', 'v0');
    const expected = canonicalJson({ version: 'v0', done_when: 'sign-up works' });
    expect(first).toMatchObject({ ok: true, specSha256: sha256(expected) });
    expect(v?.specJson).toBe(expected);
    expect(v?.specSha256).toBe(sha256(expected));
    expect(v?.state).toBe('locked');
    const again = await w.versions.lock(w.h.mission(), 'v0');
    expect(again).toEqual({ ok: false, code: 'already_locked' });
    expect(w.h.store.getVersion('m1', 'v0')?.specSha256).toBe(sha256(expected));
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'version_locked')).toHaveLength(1);
  });

  it('standard mode: v0 waits for the owner, then locks after a yes', async () => {
    const w = v0World('standard');
    const first = await w.versions.lock(w.h.mission(), 'v0');
    expect(first).toEqual({ ok: false, code: 'awaiting_owner' });
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('draft');
    const q = w.questions.open('m1');
    expect(q).toHaveLength(1);
    expect(q[0]?.text).toContain('sign-up works');
    // Asked once: a second call is the same question, not a new one.
    await w.versions.lock(w.h.mission(), 'v0');
    expect(w.questions.open('m1')).toHaveLength(1);
    await w.questions.decide({ questionId: q[0]?.id ?? '', option: 0, actor: OWNER });
    const done = await w.versions.lock(w.h.mission(), 'v0');
    expect(done).toMatchObject({ ok: true });
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('locked');
    const locked = w.h.store.listEvents('m1').filter((e) => e.kind === 'version_locked');
    expect(locked).toHaveLength(1);
    expect(locked[0]?.actor).toBe('mission:m1');
  });

  it('standard mode: a no is final and v0 stays unlocked', async () => {
    const w = v0World('standard');
    await w.versions.lock(w.h.mission(), 'v0');
    const q = w.questions.open('m1')[0];
    await w.questions.decide({ questionId: q?.id ?? '', option: 1, actor: OWNER });
    expect(await w.versions.lock(w.h.mission(), 'v0')).toEqual({ ok: false, code: 'declined' });
    expect(w.h.store.getVersion('m1', 'v0')?.specSha256).toBeNull();
  });

  it('YOLO: v0 is locked by mission:auto with an FYI and no question', async () => {
    const w = v0World('yolo');
    await w.versions.lock(w.h.mission(), 'v0');
    const events = w.h.store.listEvents('m1');
    expect(events.find((e) => e.kind === 'version_locked')?.actor).toBe('mission:auto');
    expect(events.some((e) => e.kind === 'fyi')).toBe(true);
    expect(events.some((e) => e.kind === 'question')).toBe(false);
  });

  it('an unknown version and one that already runs are refused', async () => {
    const w = v0World('yolo');
    expect(await w.versions.lock(w.h.mission(), 'nope')).toEqual({ ok: false, code: 'not_found' });
    w.h.store.setVersionState('m1', 'v0', 'in_progress');
    expect(await w.versions.lock(w.h.mission(), 'v0')).toEqual({
      ok: false,
      code: 'not_lockable',
    });
  });
});
