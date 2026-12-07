import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { Constitution, Mission } from '@ethosagent/types';
import { MissionCharterService } from '../charter-service';
import { MissionRunner } from '../runner';
import { createMissionStateMachine } from '../state-machine';
import { createMissionAuditView, createMissionStoreView } from '../store-view';
import { MissionAudit } from '../tell/audit';
import { DATA_DIR, fakeProbes, OPEN_CONSTITUTION } from './fixtures';

const CLOCK = new Date('2026-12-01T00:00:00Z');

/** The whole stack over a real in-memory SQLite store; the service, runner and audit get the view. */
export function realSetup(
  opts: { constitution?: Constitution; now?: () => Date; timeZone?: () => string } = {},
) {
  const constitution = opts.constitution ?? OPEN_CONSTITUTION;
  const store = new SQLiteMissionStore(':memory:');
  let n = 0;
  const audit = new MissionAudit(createMissionAuditView(store), { newId: () => `e${++n}` });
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
    constitution: async () => constitution,
    probes: fakeProbes(),
    defaultSandboxProvider: async () => 'e2b',
    now: opts.now ?? (() => CLOCK),
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
    maxAvailableLevel: 4,
  });
  const runner = new MissionRunner({
    store: view,
    machine,
    audit,
    charters: service,
    constitution: async () => constitution,
    goals: { create: async () => ({ id: 'g' }) },
    estimateUsd: () => 1,
    onError: () => {},
    // These suites are about the store and the tick, not the sandbox posture (`mission-posture.test.ts`).
    posture: async () => ({ ok: true }),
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

/** Runs `fn`; returns the thrown message, or `null` when it did not throw. */
export const thrown = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};

/**
 * Two store handles on ONE db file, each with its own machine and audit (two processes). `A` is the
 * machine under test: `between(fn)` runs `fn` once, after A read the mission row and before A writes
 * (another process's commit). `B` has `busy_timeout = 0`, so a commit attempted while A holds the
 * write lock fails at once instead of waiting. The mission `m1` starts `active` at level 1, sha `s1`.
 */
export function twoHandles() {
  const file = join(mkdtempSync(join(tmpdir(), 'mission-two-handles-')), 'm.db');
  const a = new SQLiteMissionStore(file);
  const b = new SQLiteMissionStore(file, { busyTimeoutMs: 0 });
  let n = 0;
  const newId = () => `e${++n}`;
  let hook: (() => void) | null = null;
  const racy = {
    getMission: (id: string) => {
      const row = a.getMission(id);
      const f = hook;
      hook = null;
      f?.();
      return row;
    },
    updateMission: (...args: Parameters<SQLiteMissionStore['updateMission']>) =>
      a.updateMission(...args),
    listMissions: (...args: Parameters<SQLiteMissionStore['listMissions']>) =>
      a.listMissions(...args),
    listBacklog: (...args: Parameters<SQLiteMissionStore['listBacklog']>) => a.listBacklog(...args),
    setBacklogState: (...args: Parameters<SQLiteMissionStore['setBacklogState']>) =>
      a.setBacklogState(...args),
    findBacklogByGoalId: (g: string) => a.findBacklogByGoalId(g),
    listEvents: (...args: Parameters<SQLiteMissionStore['listEvents']>) => a.listEvents(...args),
    atomic: <T>(fn: () => T): T => a.atomic(fn),
  };
  const A = createMissionStateMachine({
    store: racy,
    audit: new MissionAudit(createMissionAuditView(a), { newId }),
  });
  const B = createMissionStateMachine({
    store: b,
    audit: new MissionAudit(createMissionAuditView(b), { newId }),
  });
  b.insertMission({
    id: 'm1',
    personalityId: 'engineer',
    title: 't',
    charterPath: '/x',
    charterSha256: 's1',
    level: 1,
    mode: 'standard',
    traceId: 'tr',
  });
  B.machine.transition('m1', { state: 'active', expectedCharterSha256: 's1' }, 'cli');
  return {
    a,
    b,
    A,
    B,
    between: (fn: () => void) => {
      hook = fn;
    },
    row: () => {
      const m = b.getMission('m1');
      if (m === null) throw new Error('missing');
      return m;
    },
  };
}
