import { SQLiteMissionStore } from '@ethosagent/mission-store';
import type { MissionAction } from '@ethosagent/types';
import {
  type ActionLedgerDeps,
  type ActionProbes,
  MissionActionLedger,
  type UndoPorts,
} from '../act/action-ledger';
import { MissionBudget } from '../act/budget';
import { createMissionAuditView, createMissionLedgerView } from '../store-view';
import { MissionAudit } from '../tell/audit';

export const T0 = Date.parse('2026-12-01T10:00:00Z');

export function ledgerSetup(
  opts: {
    store?: SQLiteMissionStore;
    probes?: ActionProbes;
    undoPorts?: UndoPorts;
    guard?: ActionLedgerDeps['guard'];
  } = {},
) {
  const clock = { t: T0 };
  const store = opts.store ?? new SQLiteMissionStore(':memory:', { now: () => clock.t });
  if (store.getMission('m1') === null)
    store.insertMission({
      id: 'm1',
      personalityId: 'engineer',
      title: 'M1',
      charterPath: 'missions/m1/charter.yaml',
      charterSha256: 'a'.repeat(64),
      level: 1,
      mode: 'standard',
      traceId: 'trace-m1',
    });
  let n = 0;
  const audit = new MissionAudit(createMissionAuditView(store), { newId: () => `ev${++n}` });
  const lstore = createMissionLedgerView(store);
  let k = 0;
  const ledger = new MissionActionLedger({
    store: lstore,
    audit,
    now: () => clock.t,
    newId: () => `act${++k}`,
    ...(opts.probes ? { probes: opts.probes } : {}),
    ...(opts.undoPorts ? { undoPorts: opts.undoPorts } : {}),
    ...(opts.guard ? { guard: opts.guard } : {}),
  });
  const budget = (caps: ConstructorParameters<typeof MissionBudget>[0]['caps']) =>
    new MissionBudget({ store: lstore, caps, now: () => clock.t, newId: () => `res${++k}` });
  return { store, clock, audit, ledger, lstore, budget };
}

export const input = (over: Record<string, unknown> = {}) => ({
  missionId: 'm1',
  actor: 'mission:m1' as const,
  toolName: 'pr_open',
  class: 'pr_open' as const,
  target: 'o/r#1',
  reversible: true,
  undoRecipe: { closePr: 1 },
  idempotencyKey: 'm1:b1:pr_open:o/r#1',
  ...over,
});

export const actionEvents = (store: SQLiteMissionStore) =>
  store.listEvents('m1').filter((e) => e.kind === 'action');
export type { MissionAction };
