// Task 4.1: a version is achieved only after its locked suite passes in plan 03's sandbox, which is
// the goal verifier reporting `verified` (not `verified_host`, `human`, `unverified` or `legacy`).
// Enforcer: `MissionVersions.achieve` over the `VersionVerifierPort`.

import { describe, expect, it } from 'vitest';
import { fakeVerifier, v0World } from './version-fixtures';

async function locked(verifier: ReturnType<typeof fakeVerifier>) {
  const w = v0World('yolo', { versionsDeps: { verifier: verifier.port } });
  await w.versions.lock(w.h.mission(), 'v0');
  return w;
}

describe('MissionVersions.achieve', () => {
  it('a passing suite at level verified achieves the version, once', async () => {
    const verifier = fakeVerifier({ passed: true, level: 'verified' });
    const w = await locked(verifier);
    const sha = w.h.store.getVersion('m1', 'v0')?.specSha256;
    expect(await w.versions.achieve(w.h.mission(), 'v0')).toEqual({ ok: true });
    const v = w.h.store.getVersion('m1', 'v0');
    expect(v?.state).toBe('achieved');
    expect(v?.achievedAt).not.toBeNull();
    expect(verifier.calls).toEqual([{ versionId: 'v0', specSha256: sha }]);
    const events = w.h.store.listEvents('m1').filter((e) => e.kind === 'version_achieved');
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]?.payloadJson ?? '{}')).toMatchObject({
      version_id: 'v0',
      spec_sha256: sha,
      level: 'verified',
    });
    expect(await w.versions.achieve(w.h.mission(), 'v0')).toEqual({
      ok: false,
      code: 'not_achievable',
    });
    expect(verifier.calls).toHaveLength(1);
  });

  it.each(['verified_host', 'human', 'unverified', 'legacy'] as const)(
    'a pass at level %s is not enough',
    async (level) => {
      const w = await locked(fakeVerifier({ passed: true, level }));
      expect(await w.versions.achieve(w.h.mission(), 'v0')).toEqual({
        ok: false,
        code: 'not_verified',
      });
      expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('locked');
    },
  );

  it('a failing suite leaves the version where it was', async () => {
    const w = await locked(fakeVerifier({ passed: false, level: 'verified' }));
    expect(await w.versions.achieve(w.h.mission(), 'v0')).toEqual({
      ok: false,
      code: 'suite_failed',
    });
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('locked');
    expect(w.h.store.listEvents('m1').some((e) => e.kind === 'version_achieved')).toBe(false);
  });

  it('an unlocked version is not verified at all', async () => {
    const verifier = fakeVerifier({ passed: true, level: 'verified' });
    const w = v0World('yolo', { versionsDeps: { verifier: verifier.port } });
    expect(await w.versions.achieve(w.h.mission(), 'v0')).toEqual({
      ok: false,
      code: 'not_achievable',
    });
    expect(verifier.calls).toEqual([]);
  });

  it('a verifier that throws leaves the version locked', async () => {
    const w = v0World('yolo', {
      versionsDeps: {
        verifier: {
          verify: async () => {
            throw new Error('sandbox down');
          },
        },
      },
    });
    await w.versions.lock(w.h.mission(), 'v0');
    expect(await w.versions.achieve(w.h.mission(), 'v0')).toEqual({
      ok: false,
      code: 'verifier_error',
    });
    expect(w.h.store.getVersion('m1', 'v0')?.state).toBe('locked');
  });

  it('no verifier bound: nothing is ever achieved', async () => {
    const w = v0World('yolo');
    await w.versions.lock(w.h.mission(), 'v0');
    expect(await w.versions.achieve(w.h.mission(), 'v0')).toEqual({
      ok: false,
      code: 'no_verifier',
    });
  });

  it('a spec row that no longer hashes to its sha is refused', async () => {
    const verifier = fakeVerifier({ passed: true, level: 'verified' });
    const w = await locked(verifier);
    const store = w.h.store;
    const realGet = store.listVersions.bind(store);
    const tampered = new (await import('../act/versions')).MissionVersions({
      store: {
        ...w.h.view,
        listVersions: (id) =>
          realGet(id).map((v) => (v.specJson === null ? v : { ...v, specJson: `${v.specJson} ` })),
      },
      audit: w.h.audit,
      questions: w.questions,
      constitution: async () => w.constitution.now,
      verifier: verifier.port,
    });
    expect(await tampered.achieve(w.h.mission(), 'v0')).toEqual({
      ok: false,
      code: 'spec_mismatch',
    });
    expect(verifier.calls).toEqual([]);
  });
});
