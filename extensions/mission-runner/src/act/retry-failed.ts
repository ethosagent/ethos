import type { BacklogItem, Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import { isOwnerActor, missionActor } from '../actor';
import { currentVersion } from '../current-version';
import { AUTO_RETRIES, retryCounts, skipRequested } from '../retry-item';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import { ownerAnswerIn } from '../tell/question-rows';
import {
  countedDiagnoses,
  DIAGNOSIS_CAP,
  diagnosesOf,
  diagnosisRef,
  type StoredDiagnosis,
} from './diagnose';
import { type DiagnoseDeps, tellDiagnosis, writeDiagnosis } from './diagnose-item';

export interface RetryFailedDeps {
  store: Pick<MissionStoreNoUpdate, 'listBacklog' | 'listVersions' | 'listEvents'>;
  audit: Pick<MissionAudit, 'append'>;
  /** `skipByMission` absent: an item past its retries stays `failed` for the owner, as before the skip existed. */
  machine: Pick<MissionStateMachine, 'retryByMission' | 'parkByMission'> &
    Partial<Pick<MissionStateMachine, 'skipByMission'>>;
  /** The goal reads and the alert path every diagnosis uses (`DiagnoseDeps`). */
  diagnose: DiagnoseDeps;
}

/**
 * The mission's answer to a goal that failed, for each `failed` item of the CURRENT version, rank order.
 * NEVER a blind retry (plan D1): the item's newest goal is diagnosed first (`writeDiagnosis`: one
 * `item_diagnosed` per goal, at most `DIAGNOSIS_CAP` counted per item; past the cap nothing more is done and
 * `BlockedTracker` shows `diagnosis_exhausted`), then the diagnosis decides:
 * - `retry`: under YOLO back to `adopted` as `mission:auto` with the reason `retry n of 2`, at most
 *   `AUTO_RETRIES` times (the machine refuses a third, `retry_limit`); the next goal's brief carries the
 *   diagnosis ("## Previous attempt", `buildGoalBrief`). Past the retries the item is skipped
 *   (`skipByMission`: `rejected` with a loud `fyi`), so the version goes on without it.
 * - `park` (an Ethos bug): `parkByMission` (reason `ethos_bug`) and a loud alert at once (`tellDiagnosis`);
 *   `BlockedTracker` shows `ethos_bug_suspected`. Never retried until the owner retries it.
 * - `block` (environment, a repeated tamper, `unknown`): the item stays `failed`; `BlockedTracker` shows
 *   `diagnosis_blocked` with the fix. A repeated tamper is therefore classified, not retried again.
 * In standard mode the diagnosis is written the same way, but a `retry` or `park` is an owner question with
 * the action recommended; the owner's "yes" (option 0) is carried out here as `mission:<id>` on a later run.
 * Under YOLO an item the mission's review asked to skip (`skipRequested`) is skipped first. Returns the
 * retried item ids. Pinned by `diagnose-item.test.ts`, `retry-item.test.ts` and `skip-item.test.ts`.
 */
export async function retryFailedItems(
  deps: RetryFailedDeps,
  mission: Mission,
  yolo = true,
): Promise<string[]> {
  const { store, machine } = deps;
  const current = currentVersion(store.listVersions(mission.id));
  if (current === undefined) return [];
  const out: string[] = [];
  const failed = store
    .listBacklog(mission.id, 'failed')
    .filter((i) => i.versionId === current.versionId)
    .sort((a, b) => a.rank - b.rank);
  for (const item of failed) {
    const events = store.listEvents(mission.id);
    if (yolo && item.goalId !== null && skipRequested(events, item.goalId)) {
      machine.skipByMission?.(
        mission.id,
        item.id,
        `the mission's review of goal ${item.goalId} found nothing a retry could fix`,
      );
      continue;
    }
    const goalId = item.goalId ?? 'none';
    const stored = diagnosesOf(events, item.id).find((d) => d.goal_id === goalId);
    if (stored === undefined) {
      if (countedDiagnoses(events, item.id) >= DIAGNOSIS_CAP) continue;
      const d = writeDiagnosis(deps, mission, item, events, yolo);
      if (yolo && d.action === 'park') machine.parkByMission(mission.id, item.id, d.summary);
      await tellDiagnosis(deps, mission, item, d, yolo);
      if (yolo && act(deps, mission, item, d)) out.push(item.id);
      continue;
    }
    if (yolo) {
      if (act(deps, mission, item, stored)) out.push(item.id);
      continue;
    }
    // Standard: only the owner's "yes" to the diagnosis question moves the item.
    const answer = ownerAnswerIn(events, diagnosisRef(item.id, goalId));
    if (answer === null || answer.option !== 0 || !isOwnerActor({ id: answer.actor })) continue;
    if (stored.action === 'park') {
      machine.parkByMission(mission.id, item.id, stored.summary);
    } else if (stored.action === 'retry') {
      const reason = `retry: the owner chose the diagnosis fix (${stored.rule})`;
      machine.retryByMission(mission.id, item.id, missionActor(mission.id), reason);
      out.push(item.id);
    }
  }
  return out;
}

/** YOLO carries out a `retry` diagnosis: a retry while retries are left, else the skip. True when retried. */
function act(
  deps: RetryFailedDeps,
  mission: Mission,
  item: BacklogItem,
  d: StoredDiagnosis,
): boolean {
  if (d.action !== 'retry') return false;
  const { auto } = retryCounts(deps.store.listEvents(mission.id), item.id);
  if (auto >= AUTO_RETRIES) {
    deps.machine.skipByMission?.(
      mission.id,
      item.id,
      `the goal failed after ${AUTO_RETRIES} retries`,
    );
    return false;
  }
  deps.machine.retryByMission(
    mission.id,
    item.id,
    'mission:auto',
    `retry ${auto + 1} of ${AUTO_RETRIES}`,
  );
  return true;
}
