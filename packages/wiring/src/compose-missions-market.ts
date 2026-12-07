import type { MissionProgress } from '@ethosagent/mission-runner';
import type { MissionStoreNoUpdate } from '@ethosagent/types';

/**
 * The budget market's progress feed (plan missions 5.1 / 5.3, D18): what each ACTIVE mission has
 * produced and cost, read from the store view on every `MissionBudget.reserve` and `shares` call.
 * - `achievedVersions`: versions in state `achieved`; `passedMilestones`: milestones in `passed`;
 *   `doneBacklog`: backlog items in `done`.
 * - `spentUsd`: the sum of `spentUsd` over the mission's `spent` reservations, every day.
 * A paused, ended or draft mission is not in the list, so it takes no share
 * (`__tests__/compose-missions-many.test.ts`, "gives the mission with more progress per dollar the
 * higher day cap", "leaves a paused mission out of the market"). Limitation: the read is a full scan
 * of each active mission's versions, milestones, backlog and reservations; at the ten missions the
 * cap allows that is a few hundred rows per reserve.
 */
export type MarketView = Pick<
  MissionStoreNoUpdate,
  'listMissions' | 'listVersions' | 'listMilestones' | 'listBacklog' | 'listReservations'
>;

export function createMarketProgress(view: MarketView): () => Promise<MissionProgress[]> {
  return async () =>
    view.listMissions({ state: 'active' }).map((m) => ({
      missionId: m.id,
      spentUsd: view
        .listReservations(m.id)
        .reduce((sum, r) => (r.state === 'spent' ? sum + (r.spentUsd ?? 0) : sum), 0),
      achievedVersions: view.listVersions(m.id).filter((v) => v.state === 'achieved').length,
      passedMilestones: view.listMilestones(m.id).filter((x) => x.state === 'passed').length,
      doneBacklog: view.listBacklog(m.id, 'done').length,
    }));
}
