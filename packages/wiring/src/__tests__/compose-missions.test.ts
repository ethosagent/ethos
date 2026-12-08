// composeMissions (plan missions Task 1.7): inert without `missions.enabled`, ports bound to the
// initiative and goal stores, one machine, a cross-process tick lock, dispose. Link reconciliation
// is in compose-missions-links.test.ts, report turns and activation in
// compose-missions-lifecycle.test.ts; the harness is compose-missions-fixtures.ts.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DisposerStack } from '../disposer-stack';
import { tryAcquireMissionWriteLock } from '../mission-write-lock';
import {
  build,
  charter,
  dataDir,
  disposers,
  ENABLED,
  lazy,
  savedActive,
  seedInitiative,
  setConstitution,
} from './compose-missions-fixtures';

const seen = vi.hoisted(() => ({
  rawStores: [] as unknown[],
  consumers: [] as Array<{ name: string; args: unknown[] }>,
}));

// Spies on the real classes and factories: what composeMissions hands to whom.
vi.mock('@ethosagent/mission-runner', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ethosagent/mission-runner')>();
  // biome-ignore lint/suspicious/noExplicitAny: a mixin must take `any[]` rest args
  const spyClass = <T extends new (...a: any[]) => object>(name: string, C: T): T =>
    class extends C {
      // biome-ignore lint/suspicious/noExplicitAny: same
      constructor(...args: any[]) {
        super(...args);
        seen.consumers.push({ name, args });
      }
    };
  return {
    ...real,
    createMissionStateMachine: vi.fn((deps: { store: unknown }) => {
      seen.rawStores.push(deps.store);
      return real.createMissionStateMachine(deps as never);
    }),
    MissionAudit: spyClass('MissionAudit', real.MissionAudit),
    MissionCharterService: spyClass('MissionCharterService', real.MissionCharterService),
    MissionRunner: spyClass('MissionRunner', real.MissionRunner),
  };
});

beforeEach(() => {
  seen.rawStores.length = 0;
  seen.consumers.length = 0;
});

describe('composeMissions', () => {
  it('is inert when missions.enabled is absent: no db, no lock, no ledger opened', async () => {
    const rt = build();
    expect(await rt.tick()).toEqual({ skipped: 'disabled' });
    setConstitution('missions:\n  enabled: false\n');
    expect(await rt.tick()).toEqual({ skipped: 'disabled' });
    expect(existsSync(join(dataDir, 'missions.db'))).toBe(false);
    expect(existsSync(join(dataDir, 'missions.write.lock'))).toBe(false);
    expect(existsSync(join(dataDir, 'initiatives.db'))).toBe(false);
  });

  it('while missions are off and no ledger exists, save, revalidate, transition and open build nothing', async () => {
    const rt = build();
    const saved = await rt.save({ yaml: charter('habit'), actor: { id: 'cli' } });
    expect(saved).toMatchObject({ ok: false, code: 'missions_disabled' });
    expect(await rt.revalidate('habit')).toMatchObject({ ok: false, code: 'missions_disabled' });
    await expect(
      rt.transition('habit', { state: 'active', expectedCharterSha256: 'x' }, 'cli'),
    ).rejects.toThrow(/missions_disabled/);
    const { view } = await rt.open();
    expect(view.listMissions()).toEqual([]);
    expect(view.getMission('habit')).toBeNull();
    expect(view.listEvents('habit')).toEqual([]);
    expect(existsSync(join(dataDir, 'missions.db'))).toBe(false);
    expect(existsSync(join(dataDir, 'missions.write.lock'))).toBe(false);
    expect(existsSync(join(dataDir, 'missions'))).toBe(false);
    expect(seen.rawStores).toHaveLength(0);
  });

  it('a public revalidate refuses while missions are off even when a ledger exists', async () => {
    setConstitution(ENABLED);
    const rt = build();
    await savedActive(rt, 'habit');
    setConstitution('missions:\n  enabled: false\n');
    expect(await rt.revalidate('habit')).toMatchObject({ ok: false, code: 'missions_disabled' });
    expect(rt.log.warns).toEqual([]);
  });

  it('ports bind initiative-store and goal-store without the runner importing them', async () => {
    setConstitution(ENABLED);
    seedInitiative('scan');
    const create = vi.fn((i: { title: string }) => ({ id: `goal-${i.title}` }));
    const rt = build({
      goalStore: {
        create,
        list: () => [],
        get: () => null,
        getEvents: () => [],
        listReviews: () => [],
        getAttempts: () => [],
        getLock: () => null,
      },
    });
    await savedActive(rt, 'habit', ['scan']);
    lazy.store.setMissionLink('scan', 'habit');
    expect(rt.ports.briefs.listBriefsForMission('habit')).toEqual([]);
    const goal = await rt.ports.goals.create({
      missionId: 'habit',
      backlogItemId: 'b1',
      title: 'T',
      bodyMd: 'body',
      origin: 'mission:habit',
      userId: 'owner',
      workspaceKey: 'mission:habit',
      runner: { kind: 'native' },
      maxCostUsd: 1,
    });
    expect(goal).toEqual({ id: 'goal-T' });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ personalityId: 'engineer', origin: 'mission:habit', title: 'T' }),
    );
    const runnerSrc = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        '../../../../extensions/mission-runner/src/runner.ts',
      ),
      'utf8',
    );
    expect(runnerSrc).not.toMatch(/initiative-store|goal-store/);
  });

  it('builds one MissionStateMachine and hands the raw store to nothing else', () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../compose-missions.ts'),
      'utf8',
    );
    expect(src.match(/createMissionStateMachine\(/g)).toHaveLength(1);
    expect(src.match(/new SQLiteMissionStore\(/g)).toHaveLength(1);
    expect(src).not.toMatch(/updateMission|applyCharter/);
  });

  it('open() returns a read-only projection: no writer of any name is on it', async () => {
    setConstitution(ENABLED);
    const rt = build();
    await savedActive(rt, 'habit');
    const parts = await rt.open();
    expect(Object.keys(parts)).toEqual(['view']);
    const writers = [
      'insertMission',
      'updateMission',
      'insertVersion',
      'lockVersionSpec',
      'setVersionState',
      'insertMilestone',
      'setMilestoneState',
      'insertBacklogItem',
      'setBacklogState',
      'recordActionIntent',
      'settleAction',
      'appendEvent',
      'insertWakeup',
      'insertReservation',
      'insertReport',
      'atomic',
      'close',
    ];
    for (const name of writers) expect(Reflect.has(parts.view, name), name).toBe(false);
    expect(Object.keys(parts.view).sort()).toEqual(
      [
        'getEvent',
        'getMission',
        'getVersion',
        'hasEvent',
        'lineage',
        'listActions',
        'listBacklog',
        'listEvents',
        'listMilestones',
        'listMissions',
        'listReports',
        'listReservations',
        'listVersions',
        'listWakeups',
      ].sort(),
    );
    expect(parts.view.getMission('habit')?.id).toBe('habit');
  });

  it('creates the raw store once, calls the factory once and hands consumers only the view', async () => {
    setConstitution(ENABLED);
    const rt = build();
    await savedActive(rt, 'habit');
    await rt.tick();
    expect(seen.rawStores).toHaveLength(1);
    const [raw] = seen.rawStores;
    expect(Reflect.get(raw as object, 'updateMission')).toBeTypeOf('function');
    expect(seen.consumers.map((c) => c.name).sort()).toEqual([
      'MissionAudit',
      'MissionCharterService',
      'MissionRunner',
    ]);
    for (const { args } of seen.consumers) {
      const holders = [args[0], ...Object.values((args[1] ?? args[0]) as object)];
      for (const held of holders) {
        expect(held).not.toBe(raw);
        if (typeof held === 'object' && held !== null) {
          expect(Reflect.has(held, 'updateMission')).toBe(false);
          expect(Reflect.has(held, 'close')).toBe(false);
        }
      }
    }
    const { view } = await rt.open();
    expect(Reflect.has(view, 'close')).toBe(false);
    expect(Reflect.has(view, 'updateMission')).toBe(false);
    expect(Reflect.has(view, 'appendEvent')).toBe(false);
  });

  it('refuses to tick or write without the mission write lock', async () => {
    setConstitution(ENABLED);
    const rt = build({ writeLockWaitMs: 50 });
    await savedActive(rt, 'habit');
    const { view } = await rt.open();
    const before = JSON.stringify(view.listEvents('habit'));
    const held = await tryAcquireMissionWriteLock(dataDir);
    expect(held.ok).toBe(true);
    expect(await rt.tick()).toMatchObject({ skipped: 'locked' });
    expect(await rt.save({ yaml: charter('habit'), actor: { id: 'cli' } })).toMatchObject({
      ok: false,
      code: 'missions_busy',
    });
    expect(await rt.revalidate('habit')).toMatchObject({ ok: false, code: 'missions_busy' });
    expect(
      await rt.transition(
        'habit',
        { state: 'paused', pausedReason: { code: 'owner_paused', message: 'x' } },
        'cli',
      ),
    ).toBeNull();
    expect(view.getMission('habit')?.state).toBe('active');
    expect(JSON.stringify(view.listEvents('habit'))).toBe(before);
    if (held.ok) held.release();
    expect(
      await rt.transition(
        'habit',
        { state: 'paused', pausedReason: { code: 'owner_paused', message: 'x' } },
        'cli',
      ),
    ).not.toBeNull();
  });

  it('reads the constitution fresh on every tick', async () => {
    setConstitution(ENABLED);
    const rt = build();
    await savedActive(rt, 'habit');
    const { view } = await rt.open();
    const first = await rt.tick();
    expect(first.result?.enabled).toBe(true);
    expect(view.getMission('habit')?.state).toBe('active');
    setConstitution('missions:\n  enabled: false\n');
    const second = await rt.tick();
    expect(second.result?.enabled).toBe(false);
    expect(view.getMission('habit')?.state).toBe('paused');
    setConstitution(ENABLED);
    await rt.tick();
    expect(view.getMission('habit')?.state).toBe('active');
  });

  it('binds onError to the logger, never the console', async () => {
    setConstitution(ENABLED);
    const spies = (['log', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k));
    const rt = build({
      probes: {
        personalityExists: async () => {
          throw new Error('probe down');
        },
      },
    });
    // The first save needs the personality probe too, so seed the mission with a working one.
    const ok = build();
    await savedActive(ok, 'habit');
    const report = await rt.tick();
    expect(report.result?.missions).toEqual([{ id: 'habit', outcome: 'error' }]);
    expect(rt.log.warns.join('\n')).toMatch(/habit.*probe down/);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('two runners on one db never tick the same mission concurrently', async () => {
    setConstitution(ENABLED);
    let inflight = 0;
    let maxInflight = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const probes = {
      personalityExists: async (id: string) => {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        entered();
        await gate;
        inflight -= 1;
        return id === 'engineer';
      },
    };
    const a = build({ probes: { personalityExists: async (id) => id === 'engineer' } });
    await savedActive(a, 'habit');
    const slow = build({ probes });
    const other = build({ probes });
    const first = slow.tick();
    await inside;
    expect(await other.tick()).toMatchObject({ skipped: 'locked' });
    release();
    expect((await first).result?.missions).toEqual([{ id: 'habit', outcome: 'shadow' }]);
    expect(maxInflight).toBe(1);
    expect((await other.tick()).skipped).toBeUndefined();
    expect(existsSync(join(dataDir, 'missions.write.lock'))).toBe(false);
  });
});

describe('dispose lifecycle', () => {
  it('refuses every entry point after dispose and closes the store it built', async () => {
    setConstitution(ENABLED);
    const stack = new DisposerStack();
    disposers.push(stack);
    const rt = build({ disposers: stack });
    await savedActive(rt, 'habit');
    await stack.dispose();
    expect(await rt.tick()).toEqual({ skipped: 'disposed' });
    expect(await rt.save({ yaml: charter('habit'), actor: { id: 'cli' } })).toMatchObject({
      ok: false,
      code: 'missions_disposed',
    });
    expect(await rt.revalidate('habit')).toMatchObject({ ok: false, code: 'missions_disposed' });
    await expect(
      rt.transition(
        'habit',
        { state: 'paused', pausedReason: { code: 'owner_paused', message: 'x' } },
        'cli',
      ),
    ).rejects.toThrow(/missions_disposed/);
    await expect(rt.open()).rejects.toThrow(/missions_disposed/);
  });

  it('a runtime disposed before anything was built opens no store afterwards', async () => {
    setConstitution(ENABLED);
    const stack = new DisposerStack();
    disposers.push(stack);
    const rt = build({ disposers: stack });
    await stack.dispose();
    expect(await rt.save({ yaml: charter('habit'), actor: { id: 'cli' } })).toMatchObject({
      code: 'missions_disposed',
    });
    expect(existsSync(join(dataDir, 'missions.db'))).toBe(false);
    expect(seen.rawStores).toHaveLength(0);
  });

  it('dispose waits for a write in flight, then closes the store', async () => {
    setConstitution(ENABLED);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const stack = new DisposerStack();
    disposers.push(stack);
    const rt = build({
      disposers: stack,
      probes: {
        personalityExists: async (id) => {
          entered();
          await gate;
          return id === 'engineer';
        },
      },
    });
    const saving = rt.save({ yaml: charter('habit'), actor: { id: 'cli' } });
    await inside;
    const disposing = stack.dispose();
    let disposedEarly = false;
    void disposing.then(() => {
      disposedEarly = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(disposedEarly).toBe(false);
    release();
    const saved = await saving;
    expect(saved.ok).toBe(true);
    await disposing;
    expect(disposedEarly).toBe(true);
    // The row the in-flight save wrote is on disk: the store was closed after it, not under it.
    const fresh = build();
    const { view } = await fresh.open();
    expect(view.getMission('habit')?.id).toBe('habit');
  });
});

describe('lock diagnostics', () => {
  it('a busy lock names the holder and how to clear it, for a tick and for a write', async () => {
    setConstitution(ENABLED);
    const rt = build({ writeLockWaitMs: 50 });
    await savedActive(rt, 'habit');
    const held = await tryAcquireMissionWriteLock(dataDir);
    expect(held.ok).toBe(true);
    const tick = await rt.tick();
    expect(tick).toMatchObject({ skipped: 'locked', holderPid: process.pid });
    const text = tick.skipped === 'locked' ? tick.message : '';
    expect(text).toContain(`pid ${process.pid}`);
    expect(text).toContain('remove');
    expect(text).toContain(join(dataDir, 'missions.write.lock'));
    expect(text).toMatch(/tick, charter save or state change/);
    expect(rt.log.warns.some((w) => w.includes('mission tick skipped') && w.includes('pid'))).toBe(
      true,
    );
    const busy = await rt.save({ yaml: charter('habit'), actor: { id: 'cli' } });
    expect(busy).toMatchObject({ ok: false, code: 'missions_busy' });
    expect(!busy.ok && busy.message).toContain(`pid ${process.pid}`);
    if (held.ok) held.release();
  });
});
