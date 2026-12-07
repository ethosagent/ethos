// composeMissions (plan missions Tasks 1.7, 2.1): report turns outside the write lock, ends_on and
// the caps through the runtime, synchronous revalidation on activation and resume.
// Harness: compose-missions-fixtures.ts.

import { mkdirSync, rmSync } from 'node:fs';
import { FsStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import type { MissionsRuntime } from '../compose-missions';
import {
  build,
  charter,
  ENABLED,
  lazy,
  savedActive,
  seedInitiative,
  setConstitution,
} from './compose-missions-fixtures';

describe('report turns run outside the write lock (review S3)', () => {
  const withReports = (id: string): string =>
    charter(id).replace('grant: {}', 'cadence: { report: on_change }\ngrant: {}');
  const pause = {
    state: 'paused',
    pausedReason: { code: 'owner_paused', message: 'pausing' },
  } as const;

  it('a pause and a save succeed while a report turn is pending, and the report is still stored', async () => {
    setConstitution(ENABLED);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started: () => void = () => {};
    const turnStarted = new Promise<void>((r) => {
      started = r;
    });
    const rt = build({
      reportTurn: {
        runTurn: () =>
          (async function* () {
            started();
            await gate;
            yield { type: 'done', text: 'All quiet.' };
          })(),
      },
    });
    const saved = await rt.save({ yaml: withReports('habit'), actor: { id: 'cli' } });
    if (!saved.ok) throw new Error(saved.message);
    await rt.transition(
      'habit',
      { state: 'active', expectedCharterSha256: saved.charterSha256 },
      'cli',
    );
    const ticking = rt.tick();
    await turnStarted;
    // The tick's lock is released: a state change and another save go through at once.
    const moved = await rt.transition('habit', pause, 'cli');
    expect(moved?.state).toBe('paused');
    const again = await rt.save({
      yaml: withReports('other'),
      actor: { id: 'cli' },
    });
    expect(again.ok).toBe(true);
    release();
    expect((await ticking).skipped).toBeUndefined();
    const { view } = await rt.open();
    expect(view.listReports('habit').map((r) => [r.state, r.bodyMd])).toEqual([
      ['sent', 'Mission habit\n\nAll quiet.'],
    ]);
  });

  it('dispose stops waiting on a hung report turn', async () => {
    setConstitution(ENABLED);
    let started: () => void = () => {};
    const turnStarted = new Promise<void>((r) => {
      started = r;
    });
    const rt = build({
      reportTurn: {
        runTurn: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => {
              started();
              return new Promise<never>(() => undefined);
            },
          }),
        }),
      },
    });
    const saved = await rt.save({ yaml: withReports('habit'), actor: { id: 'cli' } });
    if (!saved.ok) throw new Error(saved.message);
    await rt.transition(
      'habit',
      { state: 'active', expectedCharterSha256: saved.charterSha256 },
      'cli',
    );
    const ticking = rt.tick();
    await turnStarted;
    await rt.dispose();
    await ticking;
  });
});

describe('ends_on, level cap and maxConcurrent through the runtime', () => {
  it('a tick ends a mission past its end date and releases its initiative', async () => {
    setConstitution(ENABLED);
    seedInitiative('scan');
    const rt = build({ now: () => new Date(Date.now() + 90 * 86_400_000) });
    await savedActive(rt, 'habit', ['scan']);
    expect(lazy.missionLinks.linkOf('scan')).toBe('habit');
    const res = await rt.tick();
    expect(res.result?.missions).toEqual([{ id: 'habit', outcome: 'ended' }]);
    const { view } = await rt.open();
    expect(view.getMission('habit')).toMatchObject({
      state: 'ended',
      stopReasonCode: 'stop_condition',
    });
    expect(lazy.missionLinks.linkOf('scan')).toBeNull();
  });

  it('save refuses level 1 with level_not_available', async () => {
    setConstitution(ENABLED);
    const rt = build();
    const res = await rt.save({
      yaml: charter('habit').replace('level: 0', 'level: 1\nworkspace: { provider: e2b }'),
      actor: { id: 'cli' },
    });
    expect(res).toMatchObject({ ok: false, code: 'level_not_available' });
  });

  it('activating past missions.maxConcurrent throws max_concurrent_reached', async () => {
    setConstitution(`${ENABLED}  maxConcurrent: 1\n`);
    const rt = build();
    await savedActive(rt, 'one');
    const two = await rt.save({ yaml: charter('two'), actor: { id: 'cli' } });
    if (!two.ok) throw new Error(two.message);
    await expect(
      rt.transition('two', { state: 'active', expectedCharterSha256: two.charterSha256 }, 'cli'),
    ).rejects.toThrow(/^max_concurrent_reached/);
  });
});

describe('activation and resume revalidate synchronously (Task 2.1, F11)', () => {
  /** Edits the saved charter file outside the service: its SHA-256 no longer matches the row. */
  async function editOutside(rt: MissionsRuntime, id: string): Promise<void> {
    const { view } = await rt.open();
    const path = view.getMission(id)?.charterPath ?? '';
    const storage = new FsStorage();
    const text = (await storage.read(path)) ?? '';
    await storage.writeAtomic(path, `${text}# edited by hand\n`);
  }

  it('resume of a mission whose charter no longer validates returns paused in the same call', async () => {
    setConstitution(ENABLED);
    const rt = build();
    const res = await savedActive(rt, 'habit');
    await rt.transition(
      'habit',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'brb' } },
      'cli',
    );
    await editOutside(rt, 'habit');
    const resumed = await rt.transition(
      'habit',
      { state: 'active', expectedCharterSha256: res.charterSha256 },
      'cli',
    );
    expect(resumed).toMatchObject({
      state: 'paused',
      pausedReasonCode: 'charter_changed_outside_service',
    });
    const { view } = await rt.open();
    expect(view.getMission('habit')?.state).toBe('paused');
  });

  it('resume whose charter read throws pauses the mission before the error returns', async () => {
    setConstitution(ENABLED);
    const rt = build();
    const res = await savedActive(rt, 'habit');
    await rt.transition(
      'habit',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'brb' } },
      'cli',
    );
    const { view } = await rt.open();
    const path = view.getMission('habit')?.charterPath ?? '';
    // A directory where the file was: the read fails with a non-ENOENT error.
    rmSync(path, { force: true });
    mkdirSync(path);
    await expect(
      rt.transition('habit', { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli'),
    ).rejects.toThrow();
    const after = (await rt.open()).view.getMission('habit');
    expect(after?.state).toBe('paused');
    expect(after?.pausedReasonCode).toBe('charter_invalid');
  });

  it('activation revalidates under the same lock: a draft edited outside never stays active', async () => {
    setConstitution(ENABLED);
    const rt = build();
    const res = await rt.save({ yaml: charter('habit'), actor: { id: 'cli' } });
    if (!res.ok) throw new Error(res.message);
    await editOutside(rt, 'habit');
    const activated = await rt.transition(
      'habit',
      { state: 'active', expectedCharterSha256: res.charterSha256 },
      'cli',
    );
    expect(activated?.state).toBe('paused');
  });

  it('a mission that still validates comes back active', async () => {
    setConstitution(ENABLED);
    const rt = build();
    const res = await rt.save({ yaml: charter('habit'), actor: { id: 'cli' } });
    if (!res.ok) throw new Error(res.message);
    const activated = await rt.transition(
      'habit',
      { state: 'active', expectedCharterSha256: res.charterSha256 },
      'cli',
    );
    expect(activated?.state).toBe('active');
  });
});
