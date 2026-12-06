import { createHash } from 'node:crypto';
import type { Constitution, MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionCharterService } from '../charter-service';
import { MissionRunner } from '../runner';
import { activation, charterDoc, OPEN_CONSTITUTION, OWNER, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

const MODEL: MissionActor = 'mission:m1';
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
type Setup = ReturnType<typeof runnerSetup>;
const row = (s: Setup) => {
  const m = s.store.getMission('m1');
  if (m === null) throw new Error('missing');
  return m;
};
const fileOf = async (s: Setup) => (await s.storage.read(row(s).charterPath)) ?? '';
/** A second service over the same row store, with its own storage handle (a second process). */
const secondService = (s: Setup, storage: Setup['storage']) =>
  new MissionCharterService({
    maxAvailableLevel: 4,
    storage,
    dataDir: '/home/.ethos',
    store: s.store,
    audit: s.audit,
    machine: s.machine,
    charterPort: s.charterPort,
    constitution: async () => OPEN_CONSTITUTION,
    probes: s.probes,
    defaultSandboxProvider: async () => 'e2b',
    now: () => new Date('2026-12-01T00:00:00Z'),
  });

describe('SF-2: expectedCharterSha256 is mandatory for a non-owner save of an existing mission', () => {
  it('refuses expected_sha_required without it and accepts a matching one; the owner needs none', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    const edit = yamlOf(charterDoc({ id: 'm1', title: 'Chat edit' }));
    const n = s.store.events.length;
    const missing = await s.service.save({ yaml: edit, actor: { id: MODEL } });
    expect(!missing.ok && missing.code).toBe('expected_sha_required');
    expect(s.store.events.length).toBe(n);
    expect(row(s).title).toBe('Habit Coach');
    const ok = await s.service.save({
      yaml: edit,
      actor: { id: MODEL },
      expectedCharterSha256: sha(await fileOf(s)),
    });
    expect(ok.ok).toBe(true);
    const owner = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', title: 'Owner edit' })),
      actor: OWNER,
    });
    expect(owner.ok).toBe(true);
  });

  it('creating a mission needs no expected sha', async () => {
    const s = runnerSetup();
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1' })),
      actor: { id: MODEL },
    });
    expect(r.ok).toBe(true);
  });
});

describe('SF-2: two service instances (two processes), Q6', () => {
  for (const variant of ['grantOnly', 'levelToo'] as const) {
    it(`${variant}: a stale non-owner save cannot roll back the owner's narrowing`, async () => {
      const s = runnerSetup();
      const wide = charterDoc({
        id: 'm1',
        level: 2,
        grant: { spend: { usd_per_day: 50 }, services: ['a', 'b'] },
      });
      await s.activate(yamlOf(wide), 'm1');
      const narrowed =
        variant === 'grantOnly'
          ? { ...wide, grant: { spend: { usd_per_day: 1 } } }
          : { ...wide, level: 1, grant: { spend: { usd_per_day: 1 } } };
      const ownerSvc = secondService(s, s.storage);
      const readByB = sha(await fileOf(s));
      // Process B reads the current file, then the owner's save lands in process A.
      let armed = true;
      const bStorage = new Proxy(s.storage, {
        get(target, key) {
          if (key === 'read') {
            return async (p: string) => {
              const text = await target.read(p);
              if (armed) {
                armed = false;
                const r = await ownerSvc.save({ yaml: yamlOf(narrowed), actor: OWNER });
                if (!r.ok) throw new Error(`owner save ${r.code}`);
              }
              return text;
            };
          }
          const v = Reflect.get(target, key);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const n = s.store.events.length;
      const r = await secondService(s, bStorage).save({
        yaml: yamlOf({ ...wide, title: 'model title edit' }),
        actor: { id: MODEL },
        expectedCharterSha256: readByB,
      });
      expect(!r.ok && r.code).toBe('charter_conflict');
      const m = row(s);
      const file = await fileOf(s);
      expect(file).toContain('usd_per_day: 1');
      expect(file).not.toContain('usd_per_day: 50');
      expect(m.charterSha256).toBe(sha(file));
      expect(m.title).toBe('Habit Coach');
      expect(m.level).toBe(variant === 'grantOnly' ? 2 : 1);
      // the only events are the owner's own save, none from the refused one
      expect(s.store.events.slice(n).every((e) => e.actor === OWNER.id)).toBe(true);
      expect((await s.runner.tick()).missions[0]?.outcome).toBe('idle');
    });
  }

  it('a refusal at the port does not put an older file over a file another writer saved since', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1', level: 0 })), 'm1');
    const base = charterDoc({ id: 'm1', level: 0 });
    const owner2 = secondService(s, s.storage);
    const orig = s.storage.writeAtomic.bind(s.storage);
    let once = false;
    // After THIS save's write, another process saves (file and row move on).
    s.storage.writeAtomic = async (p: string, t: string) => {
      await orig(p, t);
      if (!once) {
        once = true;
        const r = await owner2.save({
          yaml: yamlOf({ ...base, title: 'Other process' }),
          actor: OWNER,
        });
        if (!r.ok) throw new Error(r.code);
      }
    };
    const r = await s.service.save({
      yaml: yamlOf({ ...base, title: 'Mine' }),
      actor: OWNER,
    });
    expect(!r.ok && r.code).toBe('charter_conflict');
    expect(row(s).title).toBe('Other process');
    expect(await fileOf(s)).toContain('Other process');
    expect(row(s).charterSha256).toBe(sha(await fileOf(s)));
  });

  it('N8: a non-refusal error from the port puts the file this save wrote back', async () => {
    const s = runnerSetup();
    const original = yamlOf(charterDoc({ id: 'm1', level: 0 }));
    await s.activate(original, 'm1');
    s.store.updateMission = () => {
      throw new Error('disk full');
    };
    await expect(
      s.service.save({ yaml: yamlOf(charterDoc({ id: 'm1', title: 'Half' })), actor: OWNER }),
    ).rejects.toThrow('disk full');
    expect(await fileOf(s)).toBe(original);
  });
});

describe('SF-2: the store update is guarded by the sha the save read', () => {
  it('the port refuses charter_conflict when the row sha differs, and writes nothing', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    const n = s.store.events.length;
    expect(() =>
      s.charterPort.applyCharter('m1', {
        actor: OWNER.id,
        level: 0,
        mode: 'standard',
        expectedRowSha: 'stale',
        columns: { personalityId: 'engineer', title: 'x', charterSha256: 'y' },
      }),
    ).toThrow('charter_conflict');
    expect(s.store.events.length).toBe(n);
  });

  it('a row that moves between the commit read and the guarded update throws charter_conflict', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    const real = s.store.updateMission.bind(s.store);
    s.store.updateMission = (id, patch, guard) => {
      real(id, { charterSha256: 'moved-by-another-process' });
      return real(id, patch, guard);
    };
    expect(() =>
      s.charterPort.applyCharter('m1', {
        actor: OWNER.id,
        level: 0,
        mode: 'standard',
        expectedRowSha: row(s).charterSha256,
        columns: { personalityId: 'engineer', title: 'x', charterSha256: 'y' },
      }),
    ).toThrow('charter_conflict');
    // Defence in depth only: in a real transaction no other handle can move the row between the
    // read and this update (`cross-process.test.ts`). The throw leaves no event behind.
    expect(s.store.events.filter((e) => e.kind === 'level_changed')).toHaveLength(0);
  });
});

describe('SF-3: the tick acts only on the charter it validated', () => {
  it('Q5a: a save that lands while revalidate reads does not pause the mission as an outside edit', async () => {
    const s = runnerSetup();
    const base = charterDoc({ id: 'm1', level: 0 });
    await s.activate(yamlOf(base), 'm1');
    const origRead = s.storage.read.bind(s.storage);
    let armed = true;
    s.storage.read = async (p: string) => {
      if (armed) {
        armed = false;
        await s.service.save({
          yaml: yamlOf({ ...base, title: 'Renamed by owner' }),
          actor: OWNER,
        });
      }
      return origRead(p);
    };
    const t = await s.runner.tick();
    expect(row(s)).toMatchObject({ state: 'active', title: 'Renamed by owner' });
    expect(row(s).pausedReasonCode).toBeNull();
    expect(t.missions).toEqual([{ id: 'm1', outcome: 'shadow' }]);
  });

  it('Q5b: a narrowing save that commits after revalidate read the old file is never run with the old grant', async () => {
    const s = runnerSetup();
    const wideDoc = charterDoc({
      id: 'm1',
      level: 0,
      grant: { spend: { usd_per_day: 50 }, github: { org: 'acme', repos: ['prod'] } },
    });
    await s.activate(yamlOf(wideDoc), 'm1');
    const origRead = s.storage.read.bind(s.storage);
    let armed = true;
    s.storage.read = async (p: string) => {
      const text = await origRead(p); // the OLD text...
      if (armed) {
        armed = false;
        s.storage.read = origRead;
        const r = await s.service.save({ yaml: yamlOf({ ...wideDoc, grant: {} }), actor: OWNER });
        if (!r.ok) throw new Error(r.code);
      }
      return text; // ...returned after the owner's narrowing save fully committed
    };
    const seen: Array<{ ok: boolean; grant?: unknown; sha?: string }> = [];
    const runner = new MissionRunner({
      store: s.store,
      machine: s.machine,
      audit: s.audit,
      charters: {
        revalidate: async (id: string, c?: Constitution) => {
          const r = await s.service.revalidate(id, c);
          seen.push(
            r.ok ? { ok: true, grant: r.charter.grant, sha: r.charterSha256 } : { ok: false },
          );
          return r;
        },
      },
      constitution: async () => OPEN_CONSTITUTION,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {},
    });
    const t = await runner.tick();
    // revalidate noticed the row moved under its read, re-checked, and handed the runner the NEW file
    expect(seen).toEqual([{ ok: true, grant: {}, sha: row(s).charterSha256 }]);
    expect(t.missions).toEqual([{ id: 'm1', outcome: 'shadow' }]);
    expect(row(s).state).toBe('active');
  });

  it('revalidate returns the sha of the file it validated; the runner skips a row that moved after it', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1', level: 0 })), 'm1');
    const r = await s.service.revalidate('m1');
    expect(r.ok && r.charterSha256).toBe(sha(await fileOf(s)));
    const runner = new MissionRunner({
      store: s.store,
      machine: s.machine,
      audit: s.audit,
      charters: {
        revalidate: async () => ({
          ok: true as const,
          charter: (r.ok ? r.charter : undefined) as never,
          charterSha256: 'validated-an-older-file',
        }),
      },
      constitution: async () => OPEN_CONSTITUTION,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: () => {},
    });
    expect((await runner.tick()).missions).toEqual([{ id: 'm1', outcome: 'stale' }]);
  });
});

describe('draft activation is bound to the charter sha the owner reviewed', () => {
  it('refuses charter_conflict without the sha, with a stale one, and after a later save', async () => {
    const s = runnerSetup();
    const base = charterDoc({ id: 'm1', level: 0 });
    const r0 = await s.service.save({ yaml: yamlOf(base), actor: OWNER });
    if (!r0.ok) throw new Error(r0.code);
    const reviewed = r0.charterSha256;
    expect(() => s.machine.transition('m1', { state: 'active' }, OWNER.id)).toThrow(
      'charter_conflict',
    );
    expect(() =>
      s.machine.transition('m1', { state: 'active', expectedCharterSha256: 'nope' }, OWNER.id),
    ).toThrow('charter_conflict');
    // the charter is re-saved after the owner looked at it: the old sha no longer activates it
    await s.service.save({
      yaml: yamlOf({ ...base, title: 'Changed after review' }),
      actor: OWNER,
    });
    expect(() =>
      s.machine.transition('m1', { state: 'active', expectedCharterSha256: reviewed }, OWNER.id),
    ).toThrow('charter_conflict');
    expect(row(s).state).toBe('draft');
    expect(s.machine.transition('m1', activation(s), OWNER.id).state).toBe('active');
  });
});
