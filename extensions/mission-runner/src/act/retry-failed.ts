import type { Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import { currentVersion } from '../current-version';
import { AUTO_RETRIES, retryCounts } from '../retry-item';
import type { MissionStateMachine } from '../state-machine';

export interface RetryFailedDeps {
  store: Pick<MissionStoreNoUpdate, 'listBacklog' | 'listVersions' | 'listEvents'>;
  machine: Pick<MissionStateMachine, 'retryByMission'>;
}

/**
 * YOLO's answer to a goal that failed: each `failed` item of the CURRENT version goes back to
 * `adopted` as `mission:auto` with the reason `retry n of 2`, at most `AUTO_RETRIES` times per item
 * (the machine refuses a third, `retry_limit`). The rank is kept, so `ActBridge.#startGoals` runs
 * the item before later-ranked ones. Standard mode never calls this: its owner retries. Returns the
 * retried item ids. After the last retry the item stays `failed` and `BlockedTracker` says so
 * (`item_failed`). Pinned by `retry-item.test.ts`.
 */
export function retryFailedItems(deps: RetryFailedDeps, mission: Mission): string[] {
  const { store, machine } = deps;
  const current = currentVersion(store.listVersions(mission.id));
  if (current === undefined) return [];
  const events = store.listEvents(mission.id);
  const out: string[] = [];
  const failed = store
    .listBacklog(mission.id, 'failed')
    .filter((i) => i.versionId === current.versionId)
    .sort((a, b) => a.rank - b.rank);
  for (const item of failed) {
    const { auto } = retryCounts(events, item.id);
    if (auto >= AUTO_RETRIES) continue;
    const reason = `retry ${auto + 1} of ${AUTO_RETRIES}`;
    machine.retryByMission(mission.id, item.id, 'mission:auto', reason);
    out.push(item.id);
  }
  return out;
}
