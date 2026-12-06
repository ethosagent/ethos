// composeMissions (plan missions Task 1.7): inert without `missions.enabled`, ports bound to the
// initiative and goal stores, one machine, a cross-process tick lock, link reconciliation.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Logger } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ComposeMissionsDeps,
  composeMissions,
  type MissionsRuntime,
} from '../compose-missions';
import { DisposerStack } from '../disposer-stack';
import { createLazyInitiativeStore, type LazyInitiativeStore } from '../initiatives';
import { tryAcquireMissionTickLock } from '../mission-tick-lock';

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

let home: string;
let dataDir: string;
let lazy: LazyInitiativeStore;
const disposers: DisposerStack[] = [];

beforeEach(() => {
  seen.rawStores.length = 0;
  seen.consumers.length = 0;
  home = mkdtempSync(join(tmpdir(), 'ethos-compose-missions-'));
  dataDir = join(home, '.ethos');
  mkdirSync(dataDir, { recursive: true });
  lazy = createLazyInitiativeStore({ storage: new FsStorage(), dataDir });
});
afterEach(async () => {
  for (const d of disposers.splice(0)) await d.dispose();
  lazy.close();
  rmSync(home, { recursive: true, force: true });
});

const setConstitution = (yaml: string) => writeFileSync(join(dataDir, 'constitution.yaml'), yaml);
const ENABLED = 'missions:\n  enabled: true\n  maxLevel: 4\n  allowYolo: true\n';
const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

const charter = (id: string, initiatives: string[] = []): string =>
  [
    `id: ${id}`,
    `title: Mission ${id}`,
    'personality: engineer',
    'outcome: Ship the thing people use',
    'level: 0',
    'mode: standard',
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    ...(initiatives.length > 0 ? [`initiatives: [${initiatives.join(', ')}]`] : []),
    'grant: {}',
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

function seedInitiative(id: string): void {
  lazy.store.upsertInitiative({
    id,
    personalityId: 'engineer',
    origin: 'human',
    parentId: null,
    state: 'active',
    configPath: `/x/${id}.yaml`,
    configHash: 'h',
    version: 1,
  });
}

function logger(): Logger & { warns: string[] } {
  const warns: string[] = [];
  return {
    warns,
    debug: () => {},
    info: () => {},
    warn: (m: string) => void warns.push(m),
    error: () => {},
  } as unknown as Logger & { warns: string[] };
}

function build(
  over: Partial<ComposeMissionsDeps> = {},
): MissionsRuntime & { log: ReturnType<typeof logger> } {
  const log = logger();
  const stack = new DisposerStack();
  disposers.push(stack);
  const runtime = composeMissions({
    storage: new FsStorage(),
    dataDir,
    log,
    personalities: { get: (id) => (id === 'engineer' ? { id } : undefined) },
    initiatives: lazy,
    goalStore: { create: (i) => ({ id: `goal-${i.title}` }) },
    disposers: stack,
    ...over,
  });
  return Object.assign(runtime, { log });
}

async function savedActive(rt: MissionsRuntime, id: string, initiatives: string[] = []) {
  const res = await rt.save({ yaml: charter(id, initiatives), actor: { id: 'cli' } });
  if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
  await rt.transition(id, { state: 'active', expectedCharterSha256: res.charterSha256 }, 'cli');
  return res;
}

describe('composeMissions', () => {
  it('is inert when missions.enabled is absent: no db, no lock, no ledger opened', async () => {
    const rt = build();
    expect(await rt.tick()).toEqual({ skipped: 'disabled' });
    setConstitution('missions:\n  enabled: false\n');
    expect(await rt.tick()).toEqual({ skipped: 'disabled' });
    expect(existsSync(join(dataDir, 'missions.db'))).toBe(false);
    expect(existsSync(join(dataDir, 'missions.tick.lock'))).toBe(false);
    expect(existsSync(join(dataDir, 'initiatives.db'))).toBe(false);
  });

  it('ports bind initiative-store and goal-store without the runner importing them', async () => {
    setConstitution(ENABLED);
    seedInitiative('scan');
    const create = vi.fn((i: { title: string }) => ({ id: `goal-${i.title}` }));
    const rt = build({ goalStore: { create } });
    await savedActive(rt, 'habit', ['scan']);
    lazy.store.setMissionLink('scan', 'habit');
    expect(rt.ports.briefs.listBriefsForMission('habit')).toEqual([]);
    const goal = await rt.ports.goals.create({
      missionId: 'habit',
      backlogItemId: 'b1',
      title: 'T',
      bodyMd: 'body',
      origin: 'mission:habit',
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
  });

  it('refuses to tick or write without the mission write lock', async () => {
    setConstitution(ENABLED);
    const rt = build({ writeLockWaitMs: 50 });
    await savedActive(rt, 'habit');
    const { view } = await rt.open();
    const before = JSON.stringify(view.listEvents('habit'));
    const held = await tryAcquireMissionTickLock(dataDir);
    expect(held).not.toBeNull();
    expect(await rt.tick()).toEqual({ skipped: 'locked' });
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
    held?.();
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
    expect(await other.tick()).toEqual({ skipped: 'locked' });
    release();
    expect((await first).result?.missions).toEqual([{ id: 'habit', outcome: 'shadow' }]);
    expect(maxInflight).toBe(1);
    expect((await other.tick()).skipped).toBeUndefined();
    expect(existsSync(join(dataDir, 'missions.tick.lock'))).toBe(false);
  });
});

describe('link reconciliation', () => {
  const linked = async (_rt: MissionsRuntime, id: string) => lazy.missionLinks.linkedTo(id);

  it('save links the listed initiatives and unlinks the removed ones, one fyi each', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    seedInitiative('ini-b');
    const rt = build();
    const first = await rt.save({
      yaml: charter('habit', ['ini-a', 'ini-b']),
      actor: { id: 'cli' },
    });
    expect(first.ok && first.links.linked.sort()).toEqual(['ini-a', 'ini-b']);
    expect((await linked(rt, 'habit')).sort()).toEqual(['ini-a', 'ini-b']);
    const { view } = await rt.open();
    const fyis = () =>
      view
        .listEvents('habit')
        .filter((e) => e.kind === 'fyi' && e.payloadJson.includes('initiative_link'));
    expect(fyis()).toHaveLength(2);
    const second = await rt.save({
      yaml: charter('habit', ['ini-a']),
      actor: { id: 'cli' },
    });
    expect(second.ok && second.links.unlinked).toEqual(['ini-b']);
    expect(await linked(rt, 'habit')).toEqual(['ini-a']);
    expect(lazy.missionLinks.linkOf('ini-b')).toBeNull();
    expect(fyis()).toHaveLength(3);
  });

  it('revalidate and startup reconcile', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    seedInitiative('ini-c');
    const rt = build();
    await savedActive(rt, 'habit', ['ini-a']);
    // Drift: the link is lost and a stale one appears.
    lazy.store.setMissionLink('ini-a', null);
    lazy.store.setMissionLink('ini-c', 'habit');
    const checked = await rt.revalidate('habit');
    expect(checked.ok).toBe(true);
    expect(await linked(rt, 'habit')).toEqual(['ini-a']);
    // Drift again, then a fresh runtime heals it on its first tick (startup).
    lazy.store.setMissionLink('ini-a', null);
    lazy.store.setMissionLink('ini-c', 'habit');
    const fresh = build();
    await fresh.tick();
    expect(await linked(fresh, 'habit')).toEqual(['ini-a']);
  });

  it('an initiative linked elsewhere is refused without owner confirmation', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    const rt = build();
    await rt.save({ yaml: charter('first', ['ini-a']), actor: { id: 'cli' } });
    const refused = await rt.save({ yaml: charter('second', ['ini-a']), actor: { id: 'cli' } });
    expect(refused).toMatchObject({ ok: false, code: 'initiative_linked_elsewhere' });
    const { view } = await rt.open();
    expect(view.getMission('second')).toBeNull();
    const notOwner = await rt.save({
      yaml: charter('second', ['ini-a']),
      actor: { id: 'reviewer' },
      confirmLinkElsewhere: true,
    });
    expect(notOwner).toMatchObject({ ok: false, code: 'initiative_linked_elsewhere' });
    expect(lazy.missionLinks.linkOf('ini-a')).toBe('first');
    const confirmed = await rt.save({
      yaml: charter('second', ['ini-a']),
      actor: { id: 'cli' },
      confirmLinkElsewhere: true,
    });
    expect(confirmed.ok).toBe(true);
    expect(lazy.missionLinks.linkOf('ini-a')).toBe('second');
    expect(await linked(rt, 'first')).toEqual([]);
  });
});

describe('terminal missions release their initiatives', () => {
  for (const [state, stopReason] of [
    ['stopped', { code: 'owner_stopped', message: 'done' }],
    ['ended', undefined],
  ] as const) {
    it(`a ${state} mission unlinks every initiative, one fyi each`, async () => {
      setConstitution(ENABLED);
      seedInitiative('ini-a');
      seedInitiative('ini-b');
      const rt = build();
      await savedActive(rt, 'habit', ['ini-a', 'ini-b']);
      expect(lazy.missionLinks.linkedTo('habit').sort()).toEqual(['ini-a', 'ini-b']);
      const { view } = await rt.open();
      const fyis = () =>
        view
          .listEvents('habit')
          .filter((e) => e.kind === 'fyi' && e.payloadJson.includes('"change":"unlinked"'));
      expect(fyis()).toHaveLength(0);
      const moved = await rt.transition(
        'habit',
        { state, ...(stopReason ? { stopReason } : {}) },
        'cli',
      );
      expect(moved?.state).toBe(state);
      expect(lazy.missionLinks.linkedTo('habit')).toEqual([]);
      expect(fyis()).toHaveLength(2);
    });
  }

  it('the first tick of a process heals a stop made by another process', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    const a = build();
    await savedActive(a, 'habit', ['ini-a']);
    // Another process stopped it and crashed before releasing the link.
    const { view } = await a.open();
    expect(view.getMission('habit')?.state).toBe('active');
    const stopper = build();
    await stopper.transition(
      'habit',
      { state: 'stopped', stopReason: { code: 'owner_stopped', message: 'x' } },
      'cli',
    );
    lazy.store.setMissionLink('ini-a', 'habit');
    const fresh = build();
    await fresh.tick();
    expect(lazy.missionLinks.linkedTo('habit')).toEqual([]);
  });
});
