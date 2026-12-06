import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { Mission } from '@ethosagent/types';
import { MissionCharterService } from '../charter-service';
import { MissionRunner } from '../runner';
import { createMissionStateMachine } from '../state-machine';
import { createMissionStoreView } from '../store-view';
import { MissionAudit } from '../tell/audit';
import { DATA_DIR, fakeProbes, OPEN_CONSTITUTION } from './fixtures';

const CLOCK = new Date('2026-12-01T00:00:00Z');

/** The whole stack over a real in-memory SQLite store; the service, runner and audit get the view. */
export function realSetup() {
  const store = new SQLiteMissionStore(':memory:');
  let n = 0;
  const audit = new MissionAudit(createMissionStoreView(store), { newId: () => `e${++n}` });
  const { machine, charterPort } = createMissionStateMachine({ store, audit });
  const view = createMissionStoreView(store);
  const storage = new InMemoryStorage();
  const service = new MissionCharterService({
    storage,
    dataDir: DATA_DIR,
    store: view,
    audit,
    machine,
    charterPort,
    constitution: async () => OPEN_CONSTITUTION,
    probes: fakeProbes(),
    defaultSandboxProvider: async () => 'e2b',
    now: () => CLOCK,
  });
  const runner = new MissionRunner({
    store: view,
    machine,
    audit,
    charters: service,
    constitution: async () => OPEN_CONSTITUTION,
    goals: { create: async () => ({ id: 'g' }) },
    estimateUsd: () => 1,
    onError: () => {},
  });
  const row = (id = 'm1'): Mission => {
    const m = store.getMission(id);
    if (m === null) throw new Error('missing');
    return m;
  };
  return { store, view, audit, machine, charterPort, storage, service, runner, row };
}

export const attempt = (fn: () => unknown): string => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as Error).message;
  }
};
