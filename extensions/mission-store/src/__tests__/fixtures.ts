import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from '@ethosagent/sqlite';
import type { NewMission } from '@ethosagent/types';
import type { SQLiteMissionStore } from '../index';

export function tmpDb(): string {
  return join(mkdtempSync(join(tmpdir(), 'mission-store-')), 'missions.db');
}

/** The opened handle, for pragma and raw-SQL assertions. */
export function rawDb(store: SQLiteMissionStore): Database.Database {
  return Reflect.get(store, 'db');
}

export function newMission(id = 'm1', over: Partial<NewMission> = {}): NewMission {
  return {
    id,
    personalityId: 'engineer',
    title: `Mission ${id}`,
    charterPath: `missions/${id}/charter.yaml`,
    charterSha256: 'a'.repeat(64),
    level: 1,
    mode: 'standard',
    traceId: `trace-${id}`,
    ...over,
  };
}
