import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initiativesDbPath, SQLiteInitiativeStore } from '../index';
import { initiative, rawDb } from './fixtures';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'initiative-link-'));
  dirs.push(dir);
  return initiativesDbPath(dir);
}
const version = (s: SQLiteInitiativeStore) =>
  (rawDb(s).pragma('user_version') as Array<{ user_version: number }>)[0]?.user_version;
const cols = (s: SQLiteInitiativeStore) =>
  rawDb(s)
    .prepare("SELECT name FROM pragma_table_info('initiatives')")
    .all()
    .map((r) => r.name);

/** An initiative with one exploration and `n` briefs, in that order. */
function seed(store: SQLiteInitiativeStore, id: string, bodies: string[]) {
  store.upsertInitiative(initiative({ id }));
  const e = store.propose({
    initiativeId: id,
    ideaId: null,
    question: `q-${id}`,
    estimateUsd: 1,
    days: 1,
  });
  return bodies.map((bodyMd) =>
    store.submitBrief({ explorationId: e.id, bodyMd, recommendedOption: null, partial: false }),
  );
}

describe('initiatives.mission_id', () => {
  it('is additive and nullable; migration 4 is idempotent', () => {
    const path = tmpDb();
    const a = new SQLiteInitiativeStore(path);
    a.upsertInitiative(initiative());
    expect(cols(a)).toContain('mission_id');
    expect(version(a)).toBe(4);
    // Pretend a version 3 file that lacks the column but holds rows.
    rawDb(a).prepare('DROP INDEX idx_initiatives_mission_id').all();
    rawDb(a).prepare('ALTER TABLE initiatives DROP COLUMN mission_id').all();
    rawDb(a).pragma('user_version = 3');
    a.close();
    const b = new SQLiteInitiativeStore(path);
    expect(cols(b)).toContain('mission_id');
    expect(version(b)).toBe(4);
    expect(b.getInitiative('ini-1')).toEqual(initiative());
    b.close();
    // Reopen at 3 with the column already present: the step must not throw.
    const c = new SQLiteInitiativeStore(path);
    rawDb(c).pragma('user_version = 3');
    c.close();
    const d = new SQLiteInitiativeStore(path);
    expect(version(d)).toBe(4);
    d.close();
  });

  it('indexes mission_id on a fresh file and after migration 4, idempotently', () => {
    const indexes = (s: SQLiteInitiativeStore) =>
      rawDb(s)
        .prepare("SELECT name FROM pragma_index_list('initiatives')")
        .all()
        .map((r) => r.name);
    const path = tmpDb();
    const a = new SQLiteInitiativeStore(path);
    expect(indexes(a)).toContain('idx_initiatives_mission_id');
    // A version 3 file: no column, no index.
    rawDb(a).prepare('DROP INDEX idx_initiatives_mission_id').all();
    rawDb(a).prepare('ALTER TABLE initiatives DROP COLUMN mission_id').all();
    rawDb(a).pragma('user_version = 3');
    a.close();
    const b = new SQLiteInitiativeStore(path);
    expect(indexes(b)).toContain('idx_initiatives_mission_id');
    b.close();
    const c = new SQLiteInitiativeStore(path);
    expect(indexes(c).filter((n) => n === 'idx_initiatives_mission_id')).toHaveLength(1);
    c.close();
  });

  it('InitiativeRow is unchanged: the runner never sees mission_id', () => {
    const s = new SQLiteInitiativeStore(':memory:');
    s.upsertInitiative(initiative());
    s.setMissionLink('ini-1', 'm1');
    expect(s.getInitiative('ini-1')).toEqual(initiative());
    expect(s.list({ personalityId: 'ada' })).toEqual([initiative()]);
    expect(Object.keys(s.get('ini-1')?.initiative ?? {})).not.toContain('missionId');
    s.close();
  });

  it('setMissionLink links, unlinks, survives upsert, and reports an unknown initiative', () => {
    const s = new SQLiteInitiativeStore(':memory:');
    s.upsertInitiative(initiative());
    expect(s.setMissionLink('ini-1', 'm1')).toBe(true);
    s.upsertInitiative(initiative({ version: 2, configHash: 'h2' }));
    const link = () =>
      rawDb(s).prepare("SELECT mission_id FROM initiatives WHERE id = 'ini-1'").all()[0]
        ?.mission_id;
    expect(link()).toBe('m1');
    expect(s.setMissionLink('nope', 'm1')).toBe(false);
    expect(s.setMissionLink('ini-1', null)).toBe(true);
    expect(link()).toBeNull();
    s.close();
  });

  it('listBriefsForMission returns only linked initiatives briefs, rowid order', () => {
    const s = new SQLiteInitiativeStore(':memory:', { now: () => 1_000 });
    const [a1, a2] = seed(s, 'ini-a', ['a-one', 'a-two']);
    const [b1] = seed(s, 'ini-b', ['b-one']);
    const [c1] = seed(s, 'ini-c', ['c-one']);
    s.setMissionLink('ini-a', 'm1');
    s.setMissionLink('ini-c', 'm1');
    s.setMissionLink('ini-b', 'm2');
    expect(s.listBriefsForMission('m1').map((b) => b.id)).toEqual([a1?.id, a2?.id, c1?.id]);
    expect(s.listBriefsForMission('m2').map((b) => b.id)).toEqual([b1?.id]);
    expect(s.listBriefsForMission('none')).toEqual([]);
    s.setMissionLink('ini-a', null);
    expect(s.listBriefsForMission('m1').map((b) => b.id)).toEqual([c1?.id]);
    s.close();
  });
});

describe('mission link reads', () => {
  it('missionLinkOf and initiativesLinkedTo read the link; unknown ids read as unlinked', () => {
    const s = new SQLiteInitiativeStore(':memory:');
    seed(s, 'ini-a', []);
    seed(s, 'ini-b', []);
    s.setMissionLink('ini-a', 'm1');
    s.setMissionLink('ini-b', 'm1');
    expect(s.missionLinkOf('ini-a')).toBe('m1');
    expect(s.missionLinkOf('nope')).toBeNull();
    expect(s.initiativesLinkedTo('m1')).toEqual(['ini-a', 'ini-b']);
    s.setMissionLink('ini-a', null);
    expect(s.missionLinkOf('ini-a')).toBeNull();
    expect(s.initiativesLinkedTo('m1')).toEqual(['ini-b']);
    expect(s.initiativesLinkedTo('none')).toEqual([]);
    s.close();
  });
});
