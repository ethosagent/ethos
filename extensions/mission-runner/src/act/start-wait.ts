import type { BacklogItem, Mission, MissionCharter, MissionEvent } from '@ethosagent/types';
import { payloadOf } from '../event-payload';
import { repairItemIds } from './adopt-conditions';
import type { ActBridgeDeps, ActBridgeResult } from './bridge';
import { SEED_RETRY_MS } from './goal-ended';
import { ciFixInFlight, landableCommit, landedGoals } from './landed';

/** What an earlier item's goal is waiting for, which decides the words and the fix the owner is shown. */
export type EarlierWhy = 'review' | 'approval' | 'recording' | 'landing' | 'ci_fixing';

/**
 * Why `item` must not start now, or undefined (`ActBridge.#startGoals`). `seed_waiting`: its newest `goal_ended`
 * was a requeue after a seed block less than `SEED_RETRY_MS` ago (derived from events, so it survives a restart).
 * `waiting_earlier_item`: only at level 2+ (nothing lands below it) and only for a boxed mission, an earlier-rank
 * done plan item whose goal (`deps.goalWorkOf`) is still in review (`needs_review`, `awaiting_approval`), is
 * `verified`/`human` with no commit recorded yet (`recording`), or has a checked commit the lander has not put on
 * the default branch yet (`landing`; `ci_fixing` while the mission's CI repair runs on it), and only with a git
 * grant (without one nothing ever lands). Waiting for the land keeps the next goal from seeding off a main that
 * lacks the earlier work (`seed_folder_diverged`). A repair item the mission wrote itself (`ci_fix`, `version_fix`,
 * `repairItemIds`) builds ON the unlanded commit, so it never waits for it: a CI fix must start for the red commit
 * to land at all. A goal that ended done at `verified_host`/`unverified` never gets a commit, so it never waits.
 * Pinned by `seed-requeue.test.ts` and `landing-wait.test.ts`.
 */
export async function startWaitOf(
  deps: Pick<ActBridgeDeps, 'store' | 'goalWorkOf' | 'hasBox' | 'now'>,
  mission: Pick<Mission, 'level'>,
  charter: MissionCharter,
  item: BacklogItem,
  events: readonly MissionEvent[],
): Promise<ActBridgeResult['startBlocked']> {
  const { store, goalWorkOf, hasBox } = deps;
  const nowMs = (deps.now ?? Date.now)();
  for (const e of [...events].reverse()) {
    if (e.kind !== 'goal') continue;
    const p = payloadOf(e);
    if (p.code !== 'goal_ended' || p.item_id !== item.id) continue;
    if (p.requeued === true && nowMs - Date.parse(e.at) < SEED_RETRY_MS) {
      const error = typeof p.error === 'string' ? p.error : '';
      const paths = /seed_folder_diverged: (.*)$/.exec(error)?.[1] ?? '';
      const detail = [
        item.title,
        charter.workspace?.folder ?? '',
        charter.grant.git?.remote ?? '',
        paths,
      ].join('\n');
      return { code: 'seed_waiting', itemId: item.id, title: item.title, detail };
    }
    break;
  }
  if (item.kind !== 'code' || goalWorkOf === undefined || mission.level < 2) return undefined;
  if (hasBox !== undefined && !(await hasBox(charter))) return undefined;
  const backlog = store.listBacklog(item.missionId);
  const lands = (charter.grant.git?.remote ?? '') !== '' && !repairItemIds(events).has(item.id);
  const landed = lands ? landedGoals(events) : new Set<string>();
  for (const earlier of backlog
    .filter(
      (i) =>
        i.sourceKind === 'plan' &&
        i.kind === 'code' &&
        i.state === 'done' &&
        i.goalId !== null &&
        i.rank < item.rank,
    )
    .sort((a, b) => a.rank - b.rank)) {
    const work = earlier.goalId === null ? null : goalWorkOf(earlier.goalId);
    if (work === null || work === undefined) continue;
    const why: EarlierWhy | undefined =
      work.status === 'needs_review'
        ? 'review'
        : work.status === 'awaiting_approval'
          ? 'approval'
          : (work.verificationLevel === 'verified' || work.verificationLevel === 'human') &&
              !work.verifiedSha
            ? 'recording'
            : lands &&
                landableCommit(work.verificationLevel, work.verifiedSha) &&
                !landed.has(earlier.goalId ?? '')
              ? ciFixInFlight(events, backlog, earlier.id)
                ? 'ci_fixing'
                : 'landing'
              : undefined;
    if (why === undefined) continue;
    return {
      code: 'waiting_earlier_item',
      itemId: item.id,
      title: item.title,
      earlierTitle: earlier.title,
      earlierWhy: why,
    };
  }
  return undefined;
}
