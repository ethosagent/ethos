import { join } from 'node:path';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { Storage } from '@ethosagent/types';
import type { MissionGoalAudit } from './compose-missions-export';

/**
 * The goal store as a surface process reads it for `ethos missions export`: opened on first use, and
 * only when `goals.db` already exists (a process that never ran a goal creates no file). The reads
 * are `SQLiteGoalStore.get`, `getAttempts` and `listEvidence`; opening applies the store's own
 * idempotent schema steps. `close` is for the process's `DisposerStack`.
 */
export function createLazyGoalAudit(
  storage: Pick<Storage, 'exists'>,
  dataDir: string,
): { open: () => Promise<MissionGoalAudit | undefined>; close: () => void } {
  let store: SQLiteGoalStore | undefined;
  return {
    open: async () => {
      if (store === undefined) {
        const path = join(dataDir, 'goals.db');
        if (!(await storage.exists(path))) return undefined;
        store = new SQLiteGoalStore(path);
      }
      return store;
    },
    close: () => {
      store?.close();
      store = undefined;
    },
  };
}
