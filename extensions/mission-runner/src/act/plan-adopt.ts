import type {
  BacklogItem,
  Mission,
  MissionActor,
  MissionBudgetCaps,
  MissionCharter,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { currentVersion } from '../current-version';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import {
  type AdoptVerdict,
  fitsBudget,
  grantTextOf,
  inGrant,
  repairItemIds,
  scopeOpen,
} from './adopt-conditions';
import { goalHoldFloor } from './goal-hold';
import { clipText } from './text-limits';
import { type SupersedeSetupDeps, supersedeSetupFixes } from './version-fix';

export interface PlanAdoptDeps {
  store: Pick<
    MissionStoreNoUpdate,
    'listBacklog' | 'listVersions' | 'spentToday' | 'listReservations' | 'listEvents'
  >;
  audit: Pick<MissionAudit, 'append'>;
  machine: Pick<MissionStateMachine, 'adoptByMission' | 'rejectByMission'>;
  caps: (missionId: string) => Promise<MissionBudgetCaps>;
  estimateUsd: (item: BacklogItem) => number;
  now?: () => number;
  /** The goal reads `supersedeSetupFixes` re-reads a verify failure through; absent, nothing is superseded. */
  diagnose?: SupersedeSetupDeps['diagnose'];
}

const DETAIL_MAX = 300;

/**
 * Adopts the version planner's `proposed` items of the CURRENT version (plan D4, `adopt-conditions.ts`):
 * in grant (`inGrant`, over `grantTextOf`: the title and body, less a repair item's quoted output), fits the budget (`fitsBudget`) and the scope check, which
 * exempts an item written for the current version (`scopeOpen`). All hold: `adoptByMission` as
 * `mission:auto` under YOLO and `mission:<id>` otherwise (the machine writes the `decision` event).
 * One fails: YOLO rejects the item through `rejectByMission` with the code and detail in the decision
 * event and writes an `fyi` (`plan_item_rejected`); standard mode leaves it `proposed` for the Ideas
 * tab. An item already decided is not proposed any more, so a second run writes nothing. Returns the
 * adopted item ids. Pinned by `plan-adopt.test.ts`.
 */
export async function adoptPlanItems(
  deps: PlanAdoptDeps,
  mission: Mission,
  charter: MissionCharter,
  yolo: boolean,
): Promise<string[]> {
  const { store, machine, audit } = deps;
  const current = currentVersion(store.listVersions(mission.id));
  if (current === undefined) return [];
  const decidedBy: MissionActor = yolo ? 'mission:auto' : (`mission:${mission.id}` as MissionActor);
  // A fix item an older build wrote for a verify whose checks failed in their own setup is turned down first.
  supersedeSetupFixes(deps, mission.id);
  const out: string[] = [];
  const todo = store
    .listBacklog(mission.id, 'proposed')
    .filter((i) => i.sourceKind === 'plan' && i.versionId === current.versionId)
    .sort((a, b) => a.rank - b.rank);
  for (const item of todo) {
    const verdict = await verdictOf(deps, mission, charter, item);
    if (verdict.ok) {
      machine.adoptByMission(mission.id, item.id, decidedBy, 'auto-adopted: in grant, in budget');
      out.push(item.id);
      continue;
    }
    if (!yolo) continue;
    const reason = clipText(`${verdict.code}: ${verdict.detail}`, DETAIL_MAX);
    machine.rejectByMission(mission.id, item.id, decidedBy, reason);
    audit.append({
      missionId: mission.id,
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId: item.id,
      payload: {
        code: 'plan_item_rejected',
        title: clipText(`plan_item_rejected: ${item.title}`, DETAIL_MAX),
        item_id: item.id,
        reason,
      },
    });
  }
  return out;
}

async function verdictOf(
  deps: PlanAdoptDeps,
  mission: Mission,
  charter: MissionCharter,
  item: BacklogItem,
): Promise<AdoptVerdict> {
  // The title is model text too and reaches the coding goal: the grant is read over both. A repair item the
  // mission wrote itself (a CI fix, a version fix) quotes output it did not write; that output is data, not a
  // target, so its data sections are left out (`grantTextOf`, `repair-item-grant.test.ts`).
  const repairIds = repairItemIds(deps.store.listEvents(mission.id));
  const grant = inGrant(mission, charter, grantTextOf(item, repairIds));
  if (!grant.ok) return grant;
  // The least its goal could start with (`goalHoldFloor`): the start sizes the hold to the budget left.
  const budget = await fitsBudget(mission, goalHoldFloor(deps.estimateUsd(item)), {
    store: deps.store,
    caps: deps.caps,
    nowMs: (deps.now ?? Date.now)(),
  });
  if (!budget.ok) return budget;
  return scopeOpen(mission, item, deps.store.listVersions(mission.id), undefined);
}
