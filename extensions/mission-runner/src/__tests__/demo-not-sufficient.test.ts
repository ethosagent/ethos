// Task 4.4: a recording is not enough to lock a version. Enforcer: `MissionVersions.#premortemOf`
// (`demo_only_spec`, via `isDemoOnly` in think/premortem.ts).

import { describe, expect, it } from 'vitest';
import { fakeLlm, MAPPED, versionWorld } from './version-fixtures';

const recording = (checks: typeof MAPPED.checks, keep: number) => ({
  risks: MAPPED.risks,
  checks: checks.map((c, i) => (i < keep ? { ...c, backing: 'recording' as const } : c)),
});

describe('demo-only specs', () => {
  it('a spec whose only checks are recording-backed refuses lock', async () => {
    const llm = fakeLlm(recording(MAPPED.checks, 2));
    const w = versionWorld('yolo', { versionsDeps: { premortem: llm.port } });
    const r = await w.versions.lock(w.h.mission(), 'v1');
    expect(r).toEqual({ ok: false, code: 'demo_only_spec' });
    expect(w.h.store.getVersion('m1', 'v1')?.specSha256).toBeNull();
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
  });

  it('one executable check next to a recording-backed one locks', async () => {
    const llm = fakeLlm(recording(MAPPED.checks, 1));
    const w = versionWorld('yolo', { versionsDeps: { premortem: llm.port } });
    const r = await w.versions.lock(w.h.mission(), 'v1');
    expect(r).toMatchObject({ ok: true });
    const spec = w.h.store.getVersion('m1', 'v1')?.specJson ?? '';
    expect(spec).toContain('"backing":"recording"');
  });
});
