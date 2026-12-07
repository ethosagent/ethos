import { SQLiteMissionStore } from '@ethosagent/mission-store';
import type { MissionBudgetCaps } from '@ethosagent/types';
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
export const DAY = '2026-12-01';
export const LEASE = 10 * 60 * 1000;

export const ROOMY: MissionBudgetCaps = { dayUsd: 100, globalDayUsd: 1000 };

export function ledgerSetup(
  opts: {
    store?: SQLiteMissionStore;
    probes?: ActionProbes;
    undoPorts?: UndoPorts;
    guard?: ActionLedgerDeps['guard'];
    caps?: MissionBudgetCaps;
    ledger?: Partial<ActionLedgerDeps>;
    idPrefix?: string;
    storeOpts?: { isPidAlive?: (pid: number) => boolean };
  } = {},
) {
  const clock = { t: T0 };
  const store =
    opts.store ?? new SQLiteMissionStore(':memory:', { now: () => clock.t, ...opts.storeOpts });
  for (const id of ['m1', 'm2'])
    if (store.getMission(id) === null)
      store.insertMission({
        id,
        personalityId: 'engineer',
        title: id,
        charterPath: `missions/${id}/charter.yaml`,
        charterSha256: 'a'.repeat(64),
        level: 1,
        mode: 'standard',
        traceId: `trace-${id}`,
      });
  let n = 0;
  const audit = new MissionAudit(createMissionAuditView(store), {
    newId: () => `${opts.idPrefix ?? ''}ev${++n}`,
  });
  const lstore = createMissionLedgerView(store);
  let k = 0;
  const mkBudget = (caps: () => Promise<MissionBudgetCaps>) =>
    new MissionBudget({
      store: lstore,
      audit,
      caps,
      now: () => clock.t,
      newId: () => `${opts.idPrefix ?? ''}res${++k}`,
    });
  const budget = mkBudget(async () => opts.caps ?? ROOMY);
  const ledger = new MissionActionLedger({
    store: lstore,
    audit,
    budget,
    now: () => clock.t,
    newId: () => `${opts.idPrefix ?? ''}act${++k}`,
    ...(opts.probes ? { probes: opts.probes } : {}),
    ...(opts.undoPorts ? { undoPorts: opts.undoPorts } : {}),
    ...(opts.guard ? { guard: opts.guard } : {}),
    ...opts.ledger,
  });
  return { store, clock, audit, ledger, lstore, budget, mkBudget };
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
export const fyis = (store: SQLiteMissionStore, code?: string) =>
  store
    .listEvents('m1')
    .filter(
      (e) => e.kind === 'fyi' && (code === undefined || JSON.parse(e.payloadJson).code === code),
    );
