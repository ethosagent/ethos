import type { MissionStoreNoUpdate } from '@ethosagent/types';
import { z } from 'zod';
import { currentVersion } from '../current-version';
import { fyiPayloads, oneLine } from '../think/model-text';
import { MAX_PLAN_ATTEMPTS } from '../think/version-plan';

// The `plan_pending` blocked reason (`BlockedTracker`): a locked version has no plan item yet because
// the planner (`MissionPlanner.ensure`) is still trying or its answers are rejected. Pinned by
// `mission-plan-pending.test.ts`. It outranks `no_item_source` (an empty backlog while planning is not
// "no item source") and waits two ticks (`AFTER` in blocked.ts), so a first tick does not flash it.

/** The `plan_attempt` fyi payload (`MissionPlanner`) as this reason reads it. */
const AttemptMark = z.object({ plan_attempt: z.string(), reason: z.string().optional() });

/**
 * `<version>\n<rejected attempts>\n<newest reason>` while the current version is `locked` or `in_progress`
 * with a spec and no plan item, else undefined.
 */
export function planningDetail(
  store: Pick<MissionStoreNoUpdate, 'listEvents' | 'listBacklog'> &
    Partial<Pick<MissionStoreNoUpdate, 'listVersions'>>,
  missionId: string,
): string | undefined {
  const version = currentVersion(store.listVersions?.(missionId) ?? []);
  if (
    version === undefined ||
    (version.state !== 'locked' && version.state !== 'in_progress') ||
    version.specSha256 === null
  ) {
    return undefined;
  }
  const planned = store
    .listBacklog(missionId)
    .some((i) => i.sourceKind === 'plan' && i.versionId === version.versionId);
  if (planned) return undefined;
  const marks = fyiPayloads(store.listEvents(missionId), AttemptMark).filter(
    (m) => m.plan_attempt === version.specSha256,
  );
  return [version.versionId, marks.length, oneLine(marks.at(-1)?.reason ?? '', 240)].join('\n');
}

/** The owner-facing words for `planningDetail`'s text. */
export function planPendingCopy(detail: string | undefined): { sentence: string; fix: string } {
  const [version = 'the version', n = '0', reason = ''] = (detail ?? '').split('\n');
  const tries = Number(n);
  const sentence = !(tries >= 1)
    ? `Planning ${version}…`
    : `Planning ${version}: attempt ${Math.min(tries, MAX_PLAN_ATTEMPTS)} of ${MAX_PLAN_ATTEMPTS} was rejected (${reason || 'no reason recorded'}); ${
        tries >= MAX_PLAN_ATTEMPTS ? 'writing a one-item plan next.' : 'trying again.'
      }`;
  return {
    sentence,
    fix: `Nothing to do; after ${MAX_PLAN_ATTEMPTS} rejected attempts a one-item plan is written from the version's done-when.`,
  };
}
