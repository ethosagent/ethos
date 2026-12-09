import type {
  BacklogItem,
  Mission,
  MissionCharter,
  MissionEvent,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { isOwnerActor, missionActor } from '../actor';
import { currentVersion } from '../current-version';
import {
  AUTO_RETRIES,
  dependentsOf,
  retryCounts,
  skipOnlyByMission,
  skipRequested,
} from '../retry-item';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import { ownerAnswerIn } from '../tell/question-rows';
import { isVersionVerifyItem } from '../think/version-plan';
import { CHECK_SETUP_RULE } from './check-setup';
import {
  countedDiagnoses,
  DIAGNOSIS_CAP,
  diagnosesOf,
  diagnosisRef,
  type StoredDiagnosis,
} from './diagnose';
import { type DiagnoseDeps, tellDiagnosis, writeDiagnosis } from './diagnose-item';
import { seedBlockMayHaveCleared } from './goal-ended';
import { splitItem } from './split-item';
import { fixVerifyFailure } from './version-fix';

export interface RetryFailedDeps {
  store: Pick<
    MissionStoreNoUpdate,
    'listBacklog' | 'listVersions' | 'listEvents' | 'insertBacklogItem' | 'hasEvent'
  >;
  audit: Pick<MissionAudit, 'append'>;
  /**
   * `skipByMission` absent: an item past its retries stays `failed` for the owner, as before the skip existed.
   * `splitByMission` absent: a `split` diagnosis is not carried out and the item stays `failed`.
   */
  machine: Pick<MissionStateMachine, 'retryByMission' | 'parkByMission'> &
    Partial<Pick<MissionStateMachine, 'skipByMission' | 'splitByMission'>>;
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
 *   (`skipByMission`: `rejected` with a loud `fyi`), so the version goes on without it; an item later items build
 *   on (`dependentsOf`) is parked instead (`dependency_stop`) and its dependents wait for the owner's retry.
 *   First, YOLO undoes its own earlier skip of an item later items build on (`reopenSkipped`).
 * - `park` (an Ethos bug): `parkByMission` (reason `ethos_bug`) and a loud alert at once (`tellDiagnosis`);
 *   `BlockedTracker` shows `ethos_bug_suspected`. Never retried until the owner retries it.
 * - `block` (environment, a repeated tamper, `unknown`): the item stays `failed`; `BlockedTracker` shows
 *   `diagnosis_blocked` with the fix. A repeated tamper is therefore classified, not retried again.
 * - `split` (plan D2: a `too_big` rule, or the model's `spec` with parts): `splitItem` replaces the item with
 *   its parts in its place and rejects it (tool `item_split`); never a version's verify item.
 * In standard mode the diagnosis is written the same way, but a `retry` or `park` is an owner question with
 * the action recommended; the owner's "yes" (option 0) is carried out here as `mission:<id>` on a later run.
 * A version's verify item goes to `verifyFailed` instead (plan C2): fix items, never a skip or a blind retry.
 * Under YOLO an item the mission's review asked to skip (`skipRequested`) is skipped first (unless later items build
 * on it), and an item that
 * failed on a seed block is retried (counted) once the mission merged into main after it (`seedBlockMayHaveCleared`). Returns the
 * retried item ids. Pinned by `diagnose-item.test.ts`, `retry-item.test.ts` and `skip-item.test.ts`.
 */
export async function retryFailedItems(
  deps: RetryFailedDeps,
  mission: Mission,
  yolo = true,
  charter?: Pick<MissionCharter, 'grant' | 'workspace'>,
): Promise<string[]> {
  const { store, machine } = deps;
  const current = currentVersion(store.listVersions(mission.id));
  if (current === undefined) return [];
  const out: string[] = [];
  if (yolo && !(await reopenSkipped(deps, mission, current.versionId, out, charter))) return out;
  const failed = store
    .listBacklog(mission.id, 'failed')
    .filter((i) => i.versionId === current.versionId)
    .sort((a, b) => a.rank - b.rank);
  for (const item of failed) {
    const events = store.listEvents(mission.id);
    // A version's verify item is never skipped and never blindly retried: its failure becomes fix items (plan C2).
    const verify = isVersionVerifyItem(item);
    if (verify && (await verifyFailed(deps, mission, item, events, yolo, out, charter))) continue;
    // A skip the review asked for is honoured only when no later item builds on the item; otherwise it is diagnosed
    // and retried like any failure (bounded by `AUTO_RETRIES`), then parked (`skipFailedItem`), never skipped.
    const needed = dependentsOf(store.listBacklog(mission.id), item).length > 0;
    if (!verify && yolo && !needed && item.goalId !== null && skipRequested(events, item.goalId)) {
      machine.skipByMission?.(
        mission.id,
        item.id,
        `the mission's review of goal ${item.goalId} found nothing a retry could fix`,
      );
      continue;
    }
    // A seed block is the folder, not the work: once the mission merged into main after it, YOLO tries again.
    if (!verify && yolo && seedBlockMayHaveCleared(events, item.id)) {
      const { auto } = retryCounts(events, item.id);
      if (auto < AUTO_RETRIES) {
        const reason = `retry ${auto + 1} of ${AUTO_RETRIES}: the main branch moved since the workspace folder blocked its start`;
        machine.retryByMission(mission.id, item.id, 'mission:auto', reason);
        out.push(item.id);
        continue;
      }
    }
    const goalId = item.goalId ?? 'none';
    const stored = diagnosesOf(events, item.id).find((d) => d.goal_id === goalId);
    if (stored === undefined) {
      if (countedDiagnoses(events, item.id) >= DIAGNOSIS_CAP) continue;
      const d = await writeDiagnosis(deps, mission, item, events, yolo, charter);
      // The tick's lock was lost during the model call: nothing was written, nothing more is.
      if (d === null) return out;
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
    } else if (stored.action === 'split') {
      split(deps, mission, item, stored, false);
    }
  }
  return out;
}

/**
 * YOLO undoes its own skip of an item later items build on (`skipOnlyByMission`, `dependentsOf`): a skip recorded
 * before that guard existed, or one an owner's retry did not reach. The item's goal is diagnosed first (one
 * `item_diagnosed` per goal, within `DIAGNOSIS_CAP`), so the fresh goal's brief carries the failing checks; a `retry`
 * diagnosis with retries left (`AUTO_RETRIES`) retries it as `mission:auto` from `rejected`. Anything else leaves it
 * `rejected`, and its dependents wait for the owner (`startWaitOf`, `waiting_earlier_item` with the retry command).
 * False when the tick's lock was lost during a model call. Pinned by `item-retry-dependents.test.ts`.
 */
async function reopenSkipped(
  deps: RetryFailedDeps,
  mission: Mission,
  versionId: string,
  out: string[],
  charter?: Pick<MissionCharter, 'grant' | 'workspace'>,
): Promise<boolean> {
  const { store, machine } = deps;
  for (const item of store.listBacklog(mission.id, 'rejected')) {
    const events = store.listEvents(mission.id);
    if (item.versionId !== versionId || !skipOnlyByMission(events, item.id)) continue;
    if (dependentsOf(store.listBacklog(mission.id), item).length === 0) continue;
    const goalId = item.goalId ?? 'none';
    let d: StoredDiagnosis | null | undefined = diagnosesOf(events, item.id).find(
      (x) => x.goal_id === goalId,
    );
    if (d === undefined) {
      if (countedDiagnoses(events, item.id) >= DIAGNOSIS_CAP) continue;
      d = await writeDiagnosis(deps, mission, item, events, true, charter);
      if (d === null) return false;
      await tellDiagnosis(deps, mission, item, d, true);
    }
    const { auto } = retryCounts(events, item.id);
    if (d.action !== 'retry' || auto >= AUTO_RETRIES) continue;
    const reason = `retry ${auto + 1} of ${AUTO_RETRIES}: later items build on it, so the mission's skip is undone`;
    machine.retryByMission(mission.id, item.id, 'mission:auto', reason);
    out.push(item.id);
  }
  return true;
}

/**
 * A failed verify item (`isVersionVerifyItem`), in both modes. Its newest goal is diagnosed first (no
 * `DIAGNOSIS_CAP`: `VERSION_FIX_ROUNDS` bounds it). An Ethos bug or an environment cause stays D1's: on the
 * fresh diagnosis the park, the alert and a YOLO `retry` are done here (true); a stored one goes on to the
 * generic path (false: YOLO's `act`, or the owner's answer in standard mode). Anything else is a failing
 * version: `fixVerifyFailure` writes the fix items and re-adopts the verify item, or past its rounds records
 * `version_verify_failed`. No owner question is asked on that path. True when the item was handled.
 */
async function verifyFailed(
  deps: RetryFailedDeps,
  mission: Mission,
  item: BacklogItem,
  events: readonly MissionEvent[],
  yolo: boolean,
  out: string[],
  charter?: Pick<MissionCharter, 'grant' | 'workspace'>,
): Promise<boolean> {
  const goalId = item.goalId ?? 'none';
  const stored = diagnosesOf(events, item.id).find((d) => d.goal_id === goalId);
  const d = stored ?? (await writeDiagnosis(deps, mission, item, events, yolo, charter));
  if (d === null) return true;
  // The checks failed in their own setup (act/check-setup.ts): the code is not in question, so no fix item; the
  // verify runs again with a fresh goal whose brief carries the setup note (`buildGoalBrief`). A `block` stays failed.
  if (d.rule === CHECK_SETUP_RULE) {
    if (stored === undefined) await tellDiagnosis(deps, mission, item, d, yolo);
    if (d.action === 'retry' && item.state === 'failed') {
      const reason = `redraft the checks: ${d.summary}`;
      deps.machine.retryByMission(mission.id, item.id, missionActor(mission.id), reason);
      out.push(item.id);
    }
    return true;
  }
  if (d.ethos_bug || d.cause === 'environment') {
    if (stored !== undefined) return false;
    if (yolo && d.action === 'park') deps.machine.parkByMission(mission.id, item.id, d.summary);
    await tellDiagnosis(deps, mission, item, d, yolo);
    if (yolo && act(deps, mission, item, d)) out.push(item.id);
    return true;
  }
  if (fixVerifyFailure(deps, mission, item).kind === 'fixing') out.push(item.id);
  return true;
}

/** Carries out a `split` diagnosis (`splitItem`) when the machine can; else the item stays `failed`. */
function split(
  deps: RetryFailedDeps,
  mission: Mission,
  item: BacklogItem,
  d: StoredDiagnosis,
  yolo: boolean,
): void {
  const { splitByMission } = deps.machine;
  if (splitByMission === undefined) return;
  splitItem(
    {
      store: deps.store,
      audit: deps.audit,
      machine: { splitByMission: splitByMission.bind(deps.machine) },
    },
    mission,
    item,
    d,
    yolo,
  );
}

/**
 * YOLO carries out a `retry` diagnosis: a retry while retries are left, else the skip; a `split` diagnosis is
 * split (`splitItem`). True when retried.
 */
function act(
  deps: RetryFailedDeps,
  mission: Mission,
  item: BacklogItem,
  d: StoredDiagnosis,
): boolean {
  if (d.action === 'split') {
    split(deps, mission, item, d, true);
    return false;
  }
  if (d.action !== 'retry') return false;
  const { auto } = retryCounts(deps.store.listEvents(mission.id), item.id);
  if (auto >= AUTO_RETRIES) {
    // A verify item is never skipped: a version without it is never achieved (`createVersionVerifier`).
    if (isVersionVerifyItem(item)) return false;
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
