import type { Mission, MissionActor, Storage } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { type LevelMoveDeps, moveMissionLevel } from '../mission-level';
import { undoRefusal } from '../mission-undo';

// Task 3.4: promote and demote (`moveMissionLevel`) and the refusal words (`undoRefusal`).

const SHA = 'sha-1';
const yamlOf = (level: number): string => `id: m1
title: Grow
personality: pm
outcome: more
level: ${level}
mode: standard
versions: [{ id: v0, done_when: works }]
grant: {}
stop: { ends_on: 2099-01-01 }
`;

function setup(rowLevel: number, charterLevel: number, over: Partial<LevelMoveDeps> = {}) {
  const mission = { id: 'm1', level: rowLevel, charterSha256: SHA } as unknown as Mission;
  const transition = vi.fn(async (_id: string, change: { level?: number }) => ({
    ...mission,
    level: change.level,
  })) as unknown as LevelMoveDeps['runtime']['transition'];
  const save = vi.fn(async () => ({
    ok: true as const,
    mission: { ...mission, level: charterLevel } as Mission,
    charterSha256: SHA,
    created: false,
    events: [],
    links: { linked: [], unlinked: [], refused: [] },
    diff: {} as never,
  })) as unknown as LevelMoveDeps['runtime']['save'];
  const storage = {
    read: async () => yamlOf(charterLevel),
  } as unknown as Storage;
  const deps: LevelMoveDeps = {
    runtime: {
      open: async () => ({ view: { getMission: (id: string) => (id === 'm1' ? mission : null) } }),
      transition,
      save,
    } as unknown as LevelMoveDeps['runtime'],
    storage,
    dataDir: '/d',
    ...over,
  };
  deps.runtime.transition = transition;
  deps.runtime.save = save;
  return { deps, transition, save };
}

describe('moveMissionLevel', () => {
  it('demote lowers one step through transition as the given actor, with the level move marked', async () => {
    const s = setup(1, 1);
    const r = await moveMissionLevel(s.deps, 'm1', 'demote', 'cli');
    expect(r).toMatchObject({ ok: true, from: 1, to: 0 });
    expect(s.transition).toHaveBeenCalledWith('m1', { level: 0 }, 'cli', { level_move: 'demote' });
    expect(s.save).not.toHaveBeenCalled();
  });

  it('demote at level 0 refuses level_minimum and writes nothing', async () => {
    const s = setup(0, 1);
    expect(await moveMissionLevel(s.deps, 'm1', 'demote', 'cli')).toMatchObject({
      ok: false,
      code: 'level_minimum',
    });
    expect(s.transition).not.toHaveBeenCalled();
  });

  it('promote re-saves the unchanged charter as the owner, confirming the widening, up to the charter level', async () => {
    const s = setup(0, 1);
    const r = await moveMissionLevel(s.deps, 'm1', 'promote', 'web:admin' as MissionActor);
    expect(r).toMatchObject({ ok: true, from: 0, to: 1 });
    expect(s.save).toHaveBeenCalledWith({
      yaml: yamlOf(1),
      actor: { id: 'web:admin' },
      confirmWiden: true,
      expectedCharterSha256: SHA,
    });
    expect(s.transition).not.toHaveBeenCalled();
  });

  it('promote refuses to lift a mode brake with the level (S6): a standard row under a yolo charter', async () => {
    const yolo = yamlOf(1).replace('mode: standard', 'mode: yolo');
    const braked = setup(0, 1, { storage: { read: async () => yolo } as unknown as Storage });
    Object.assign(braked.deps.runtime, {
      open: async () => ({
        view: { getMission: () => ({ id: 'm1', level: 0, mode: 'standard', charterSha256: SHA }) },
      }),
    });
    const r = await moveMissionLevel(braked.deps, 'm1', 'promote', 'cli');
    expect(r).toMatchObject({ ok: false, code: 'promote_widens_more_than_level' });
    expect(r.ok === false && r.message).toContain('mode -> yolo');
    expect(braked.save).not.toHaveBeenCalled();

    // the same charter over a row that is already yolo widens the level only: it is saved
    const free = setup(0, 1, { storage: { read: async () => yolo } as unknown as Storage });
    Object.assign(free.deps.runtime, {
      open: async () => ({
        view: { getMission: () => ({ id: 'm1', level: 0, mode: 'yolo', charterSha256: SHA }) },
      }),
    });
    expect(await moveMissionLevel(free.deps, 'm1', 'promote', 'cli')).toMatchObject({ ok: true });
    expect(free.save).toHaveBeenCalledTimes(1);
  });

  it('promote reaches MAX_AVAILABLE_LEVEL (3) and never passes it: level 4 is level_unavailable and nothing is saved', async () => {
    const up = setup(2, 3);
    expect(await moveMissionLevel(up.deps, 'm1', 'promote', 'cli')).toMatchObject({
      ok: true,
      from: 2,
      to: 3,
    });
    const s = setup(3, 4);
    expect(await moveMissionLevel(s.deps, 'm1', 'promote', 'cli')).toMatchObject({
      ok: false,
      code: 'level_unavailable',
    });
    expect(s.save).not.toHaveBeenCalled();
  });

  it('promote above the charter refuses level_above_charter and says to edit the charter', async () => {
    const s = setup(0, 0);
    const r = await moveMissionLevel(s.deps, 'm1', 'promote', 'cli');
    expect(r).toMatchObject({ ok: false, code: 'level_above_charter' });
    expect(r.ok === false && r.message).toMatch(/edit the charter/);
    expect(s.save).not.toHaveBeenCalled();
  });

  it('the save refusal (constitution ceiling, owner) comes back as its own code', async () => {
    const s = setup(0, 1);
    s.deps.runtime.save = vi.fn(async () => ({
      ok: false as const,
      code: 'level_above_ceiling',
      message: 'level 1 is above missions.maxLevel 0',
    })) as unknown as LevelMoveDeps['runtime']['save'];
    expect(await moveMissionLevel(s.deps, 'm1', 'promote', 'cli')).toEqual({
      ok: false,
      code: 'level_above_ceiling',
      message: 'level 1 is above missions.maxLevel 0',
    });
  });

  it('a held lock is missions_busy and an unknown mission is mission_not_found', async () => {
    const s = setup(1, 1);
    s.deps.runtime.transition = vi.fn(async () => null);
    expect(await moveMissionLevel(s.deps, 'm1', 'demote', 'cli')).toMatchObject({
      code: 'missions_busy',
    });
    expect(await moveMissionLevel(s.deps, 'nope', 'demote', 'cli')).toMatchObject({
      code: 'mission_not_found',
    });
  });

  it('a machine refusal thrown as "code: message" becomes that code', async () => {
    const s = setup(1, 1);
    s.deps.runtime.transition = vi.fn(async () => {
      throw new Error('owner_required: only the owner');
    });
    expect(await moveMissionLevel(s.deps, 'm1', 'demote', 'cli')).toMatchObject({
      ok: false,
      code: 'owner_required',
    });
  });
});

describe('undoRefusal', () => {
  it('maps the ledger codes to the wire reasons', () => {
    expect(undoRefusal('not_reversible')).toMatchObject({
      reason: 'irreversible',
      kind: 'conflict',
    });
    expect(undoRefusal('no_undo_port').reason).toBe('irreversible');
    expect(undoRefusal('already_undone')).toMatchObject({
      reason: 'already_undone',
      kind: 'conflict',
    });
    expect(undoRefusal('not_found').kind).toBe('not_found');
    expect(undoRefusal('owner_required').kind).toBe('forbidden');
    expect(undoRefusal('guard:stale_charter').reason).toBe('guard_refused');
    expect(undoRefusal('weird_new_code').message).toContain('weird new code');
  });
});
