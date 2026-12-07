// Task 4.2: the pre-mortem. Every version after v0 needs a `premortem` event linked to it, and every
// risk in it needs a mapped check; the risks and their checks are part of the hashed spec.
// Enforcers: `MissionVersions.lock` (refuses `premortem_missing` and `premortem_unmapped`),
// `writePremortem` / `parsePremortem` in `think/premortem.ts`, `specOf`.

import type { MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionVersions } from '../act/versions';
import { fakeLlm, MAPPED, UNMAPPED, versionWorld } from './version-fixtures';

const OWNER: MissionActor = 'web:admin';

const premortems = (w: ReturnType<typeof versionWorld>) =>
  w.h.store.listEvents('m1').filter((e) => e.kind === 'premortem');

describe('the pre-mortem before a version locks', () => {
  it('v1 cannot lock without a premortem event linked to it', async () => {
    const w = versionWorld('yolo');
    const bare = new MissionVersions({
      store: w.h.view,
      audit: w.h.audit,
      questions: w.questions,
      constitution: async () => w.constitution.now,
      atomic: (fn) => w.h.store.atomic(fn),
    });
    expect(await bare.lock(w.h.mission(), 'v1')).toEqual({ ok: false, code: 'premortem_missing' });
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
    expect(premortems(w)).toEqual([]);
    // A model that throws is the same: no premortem, no lock.
    const broken = new MissionVersions({
      store: w.h.view,
      audit: w.h.audit,
      questions: w.questions,
      constitution: async () => w.constitution.now,
      premortem: {
        draft: async () => {
          throw new Error('llm down');
        },
      },
    });
    expect(await broken.lock(w.h.mission(), 'v1')).toEqual({
      ok: false,
      code: 'premortem_missing',
    });
    // With a model the premortem is written and linked, and the lock follows.
    const llm = fakeLlm();
    const ok = versionWorld('yolo', { versionsDeps: { premortem: llm.port } });
    expect(await ok.versions.lock(ok.h.mission(), 'v1')).toMatchObject({ ok: true });
    const event = premortems(ok)[0];
    expect(event).toBeDefined();
    expect(ok.h.store.getVersion('m1', 'v1')?.premortemEventId).toBe(event?.id);
    expect(event?.refId).toBe('v1');
  });

  it('v0 needs no premortem', async () => {
    const llm = fakeLlm();
    const w = versionWorld('yolo', { versionsDeps: { premortem: llm.port } });
    w.h.store.setVersionState('m1', 'v0', 'draft');
    expect(await w.versions.lock(w.h.mission(), 'v0')).toMatchObject({ ok: true });
    expect(llm.calls).toEqual([]);
    expect(premortems(w)).toEqual([]);
  });

  it('a risk with no mapped check refuses lock with premortem_unmapped', async () => {
    const llm = fakeLlm(UNMAPPED);
    const w = versionWorld('yolo', { versionsDeps: { premortem: llm.port } });
    expect(await w.versions.lock(w.h.mission(), 'v1')).toEqual({
      ok: false,
      code: 'premortem_unmapped',
    });
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
    expect(w.h.store.getVersion('m1', 'v1')?.specSha256).toBeNull();
    expect(w.h.store.listEvents('m1').some((e) => e.kind === 'version_locked')).toBe(false);
    // The owner is never asked to approve a spec that cannot lock.
    const std = versionWorld('standard', { versionsDeps: { premortem: fakeLlm(UNMAPPED).port } });
    expect(await std.versions.lock(std.h.mission(), 'v1')).toEqual({
      ok: false,
      code: 'premortem_unmapped',
    });
    expect(std.questions.open('m1')).toEqual([]);
  });

  it('a check id that no check carries does not map a risk', async () => {
    const dangling = {
      risks: [{ id: 'r1', text: 'x', checkIds: ['ghost'] }],
      checks: [{ id: 'c1', text: 'y' }],
    };
    const w = versionWorld('yolo', { versionsDeps: { premortem: fakeLlm(dangling).port } });
    expect(await w.versions.lock(w.h.mission(), 'v1')).toEqual({
      ok: false,
      code: 'premortem_unmapped',
    });
  });

  it('a premortem with no risks at all is refused too', async () => {
    const w = versionWorld('yolo', {
      versionsDeps: { premortem: fakeLlm({ risks: [], checks: [] }).port },
    });
    expect(await w.versions.lock(w.h.mission(), 'v1')).toEqual({
      ok: false,
      code: 'premortem_unmapped',
    });
  });

  it('a second attempt that maps every risk locks, and the model is asked at most three times', async () => {
    const llm = fakeLlm((n) => (n < 2 ? UNMAPPED : MAPPED));
    const w = versionWorld('yolo', { versionsDeps: { premortem: llm.port } });
    expect(await w.versions.lock(w.h.mission(), 'v1')).toMatchObject({ ok: false });
    expect(await w.versions.lock(w.h.mission(), 'v1')).toMatchObject({ ok: true });
    expect(llm.calls).toHaveLength(2);
    const never = fakeLlm(UNMAPPED);
    const stuck = versionWorld('yolo', { versionsDeps: { premortem: never.port } });
    for (let i = 0; i < 6; i++) await stuck.versions.lock(stuck.h.mission(), 'v1');
    expect(never.calls).toHaveLength(3);
  });

  it('risk checks are inside the hashed spec', async () => {
    const sha = async (checkText: string) => {
      const out = {
        ...MAPPED,
        checks: [{ id: 'c1', text: checkText }, MAPPED.checks[1]],
      };
      const w = versionWorld('yolo', { versionsDeps: { premortem: fakeLlm(out).port } });
      await w.versions.lock(w.h.mission(), 'v1');
      const v = w.h.store.getVersion('m1', 'v1');
      return { sha: v?.specSha256, json: v?.specJson ?? '' };
    };
    const a = await sha('a used reset token is rejected');
    const b = await sha('a used reset token is rejected, and so is an expired one');
    expect(a.sha).toMatch(/^[0-9a-f]{64}$/);
    expect(a.sha).not.toBe(b.sha);
    expect(a.json).toContain('a used reset token is rejected');
    expect(a.json).toContain('the session id rotates on login');
    expect(a.json).toContain('"r1"');
  });

  it('YOLO writes the premortem with actor mission:auto', async () => {
    const w = versionWorld('yolo', { versionsDeps: { premortem: fakeLlm().port } });
    await w.versions.lock(w.h.mission(), 'v1');
    const [event] = premortems(w);
    expect(event?.actor).toBe('mission:auto');
    expect(JSON.parse(event?.payloadJson ?? '{}')).toMatchObject({
      version_id: 'v1',
      risks: [{ id: 'r1', checkIds: ['c1'] }, { id: 'r2' }],
    });
    const kinds = w.h.store.listEvents('m1').map((e) => e.kind);
    expect(kinds.indexOf('premortem')).toBeLessThan(kinds.indexOf('version_locked'));
  });

  it('standard shows the premortem in the scope approval payload', async () => {
    const w = versionWorld('standard', { versionsDeps: { premortem: fakeLlm().port } });
    expect(await w.versions.scope(w.h.mission(), 'v1')).toEqual({
      ok: false,
      code: 'awaiting_owner',
    });
    const [event] = premortems(w);
    expect(event?.actor).toBe('mission:m1');
    const q = w.questions.open('m1');
    expect(q).toHaveLength(1);
    expect(q[0]?.text).toContain('a reset token is reused');
    expect(q[0]?.text).toContain('a used reset token is rejected');
    expect(q[0]?.text).toContain('a session survives login');
    // The owner approves exactly the spec the premortem is part of.
    await w.questions.decide({ questionId: q[0]?.id ?? '', option: 0, actor: OWNER });
    expect(await w.versions.lock(w.h.mission(), 'v1')).toMatchObject({ ok: true });
    expect(w.h.store.getVersion('m1', 'v1')?.premortemEventId).toBe(event?.id);
    expect(premortems(w)).toHaveLength(1);
  });

  it('advance runs the premortem and locks v1 under YOLO', async () => {
    const w = versionWorld('yolo', { versionsDeps: { premortem: fakeLlm().port } });
    expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v1' });
    expect(premortems(w)).toHaveLength(1);
  });
});
