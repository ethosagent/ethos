// composeMissions (plan missions Task 1.7): inert without `missions.enabled`, ports bound to the
// initiative and goal stores, one machine, a cross-process tick lock, link reconciliation.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
import { tryAcquireMissionWriteLock } from '../mission-write-lock';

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

function seedInitiative(id: string, personalityId = 'engineer'): void {
  lazy.store.upsertInitiative({
    id,
    personalityId,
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

  it('a passing revalidate heals drifted links', async () => {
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
    // The tick revalidates every active mission, so it heals the same drift.
    lazy.store.setMissionLink('ini-a', null);
    lazy.store.setMissionLink('ini-c', 'habit');
    await build().tick();
    expect(await linked(rt, 'habit')).toEqual(['ini-a']);
  });

  it('a charter edited outside the service is not trusted to drive links', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    seedInitiative('ini-evil');
    const rt = build();
    await savedActive(rt, 'habit', ['ini-a']);
    const file = join(dataDir, 'missions', 'habit', 'charter.yaml');
    writeFileSync(file, charter('habit', ['ini-a', 'ini-evil']));
    const checked = await rt.revalidate('habit');
    expect(checked.ok).toBe(false);
    expect(await linked(rt, 'habit')).toEqual(['ini-a']);
    expect(lazy.missionLinks.linkOf('ini-evil')).toBeNull();
    const { view } = await rt.open();
    expect(view.getMission('habit')).toMatchObject({
      state: 'paused',
      pausedReasonCode: 'charter_changed_outside_service',
    });
    await build().tick();
    expect(lazy.missionLinks.linkOf('ini-evil')).toBeNull();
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
    // The old holder's timeline says where the initiative went.
    const unlinked = view
      .listEvents('first')
      .filter((e) => e.kind === 'fyi' && e.payloadJson.includes('"change":"unlinked"'));
    expect(unlinked).toHaveLength(1);
    expect(JSON.parse(unlinked[0]?.payloadJson ?? '{}')).toMatchObject({
      initiative_id: 'ini-a',
      to_mission: 'second',
    });
  });

  it('refuses to link an initiative of another personality (initiative_wrong_personality)', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-ok');
    seedInitiative('ini-other', 'researcher');
    const rt = build();
    const res = await rt.save({
      yaml: charter('habit', ['ini-ok', 'ini-other']),
      actor: { id: 'cli' },
    });
    expect(res.ok && res.links.linked).toEqual(['ini-ok']);
    expect(res.ok && res.links.refused).toEqual([
      { initiativeId: 'ini-other', code: 'initiative_wrong_personality' },
    ]);
    expect(lazy.missionLinks.linkOf('ini-other')).toBeNull();
  });

  it('a holder that is missing does not block a link', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-b');
    const rt = build();
    // `ini-b` is linked to a mission that does not exist (a crash left it behind).
    lazy.store.setMissionLink('ini-b', 'ghost');
    const ok = await rt.save({ yaml: charter('second', ['ini-b']), actor: { id: 'cli' } });
    expect(ok.ok).toBe(true);
    expect(lazy.missionLinks.linkOf('ini-b')).toBe('second');
  });

  it('a holder that is stopped does not block a link', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    const rt = build();
    await savedActive(rt, 'first', ['ini-a']);
    // Another process stopped it and crashed before releasing the link.
    await rt.transition(
      'first',
      { state: 'stopped', stopReason: { code: 'owner_stopped', message: 'x' } },
      'cli',
    );
    lazy.store.setMissionLink('ini-a', 'first');
    const ok = await rt.save({ yaml: charter('second', ['ini-a']), actor: { id: 'cli' } });
    expect(ok.ok).toBe(true);
    expect(lazy.missionLinks.linkOf('ini-a')).toBe('second');
  });

  it('logs initiative_linked_elsewhere once per mission and initiative', async () => {
    setConstitution(ENABLED);
    seedInitiative('ini-a');
    const rt = build();
    await rt.save({ yaml: charter('first', ['ini-a']), actor: { id: 'cli' } });
    await rt.save({
      yaml: charter('second', ['ini-a']),
      actor: { id: 'cli' },
      confirmLinkElsewhere: true,
    });
    await rt.save({
      yaml: charter('first', ['ini-a']),
      actor: { id: 'cli' },
      confirmLinkElsewhere: true,
    });
    // `second` still lists ini-a, `first` holds it: every revalidate of `second` is refused.
    await rt.revalidate('second');
    await rt.revalidate('second');
    await rt.revalidate('second');
    expect(rt.log.warns.filter((w) => w.includes('ini-a is linked to first'))).toHaveLength(1);
    expect(lazy.missionLinks.linkOf('ini-a')).toBe('first');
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

describe('N6: initiative links are written from one place', () => {
  it('setMissionLink is called only from compose-missions.ts (and the lazy facade that forwards it)', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'dist', '__tests__', '.git', '.claude'].includes(e.name)) continue;
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
          if (/\.setMissionLink\(/.test(readFileSync(p, 'utf8')))
            hits.push(p.slice(root.length + 1));
        }
      }
    };
    for (const group of ['extensions', 'packages', 'apps']) walk(join(root, group));
    expect(hits).toEqual([
      'packages/wiring/src/compose-missions.ts',
      'packages/wiring/src/initiatives.ts',
    ]);
  });
});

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

describe('Think intake (review B1)', () => {
  const BRIEF = '# Brief\n\n## Options\n\n- Add a streak counter\n- Send a weekly recap\n';

  function seedThink(): void {
    seedInitiative('scan');
    const e = lazy.store.propose({
      initiativeId: 'scan',
      ideaId: null,
      question: 'what do users want',
      estimateUsd: 1,
      days: 1,
    });
    lazy.store.addFinding({
      explorationId: e.id,
      claim: 'Users ask for streaks',
      sourceRef: 'issue:12',
      confidence: 0.8,
    });
    lazy.store.submitBrief({
      explorationId: e.id,
      bodyMd: BRIEF,
      recommendedOption: 'Add a streak counter',
      partial: false,
    });
  }

  it('a tick turns a linked initiative brief into suggestions and its findings into backlog items, once', async () => {
    setConstitution(ENABLED);
    seedThink();
    const rt = build();
    await savedActive(rt, 'habit', ['scan']);
    expect((await rt.tick()).result?.missions[0]?.outcome).toBe('shadow');
    const { view } = await rt.open();
    const kinds = () => view.listEvents('habit').map((e) => e.kind);
    expect(kinds().filter((k) => k === 'suggestion')).toHaveLength(2);
    expect(kinds().filter((k) => k === 'backlog_item')).toHaveLength(1);
    const items = view.listBacklog('habit');
    expect(items).toMatchObject([
      { sourceKind: 'discovery', title: 'Users ask for streaks', state: 'proposed' },
    ]);
    // Idempotent: another tick adds nothing.
    await rt.tick();
    expect(kinds().filter((k) => k === 'suggestion')).toHaveLength(2);
    expect(kinds().filter((k) => k === 'backlog_item')).toHaveLength(1);
    expect(view.listBacklog('habit')).toHaveLength(1);
  });

  it('an existing cross-personality link carries no ideas and no briefs into Think', async () => {
    setConstitution(ENABLED);
    seedThink();
    seedInitiative('foreign', 'researcher');
    const e = lazy.store.propose({
      initiativeId: 'foreign',
      ideaId: null,
      question: 'q',
      estimateUsd: 1,
      days: 1,
    });
    lazy.store.addFinding({
      explorationId: e.id,
      claim: 'Foreign finding',
      sourceRef: 'issue:99',
      confidence: 0.5,
    });
    lazy.store.submitBrief({
      explorationId: e.id,
      bodyMd: '# B\n\n## Options\n\n- Foreign option\n',
      recommendedOption: null,
      partial: false,
    });
    const rt = build();
    await savedActive(rt, 'habit', ['scan']);
    // A link written around the service (older data, a hand edit).
    lazy.store.setMissionLink('foreign', 'habit');
    await rt.tick();
    const { view } = await rt.open();
    expect(view.listBacklog('habit').map((i) => i.title)).toEqual(['Users ask for streaks']);
    const options = view
      .listEvents('habit')
      .filter((ev) => ev.kind === 'suggestion')
      .map((ev) => JSON.parse(ev.payloadJson).option);
    expect(options.sort()).toEqual(['Add a streak counter', 'Send a weekly recap']);
  });

  it('a tick never creates the initiative ledger', async () => {
    setConstitution(ENABLED);
    const rt = build();
    await savedActive(rt, 'habit');
    await rt.tick();
    expect(existsSync(join(dataDir, 'initiatives.db'))).toBe(false);
  });

  it('the owner adopts an idea: one decision event, the item adopted, and would_build has a parent', async () => {
    setConstitution(ENABLED);
    seedThink();
    const rt = build();
    await savedActive(rt, 'habit', ['scan']);
    await rt.tick();
    const { view } = await rt.open();
    const item = view.listBacklog('habit')[0];
    if (item === undefined) throw new Error('no backlog item');
    await expect(rt.decideIdea('habit', item.id, 'adopt', 'mission:habit')).rejects.toThrow(
      /^owner_required/,
    );
    const adopted = await rt.decideIdea('habit', item.id, 'adopt', 'cli', 'fits the outcome');
    expect(adopted).toMatchObject({ state: 'adopted' });
    await rt.tick();
    const events = view.listEvents('habit');
    const decision = events.find((e) => e.kind === 'decision');
    expect(decision?.id).toBe(adopted?.decisionEventId);
    expect(events.find((e) => e.kind === 'would_build')?.parentId).toBe(decision?.id);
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
