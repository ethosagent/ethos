import type { MissionStoreNoUpdate } from '@ethosagent/types';
import { z } from 'zod';
import { currentVersion } from '../current-version';
import { fyiPayloads, oneLine } from '../think/model-text';
import { MAX_PLAN_ATTEMPTS } from '../think/version-plan';

// The `plan_pending` blocked reason (`BlockedTracker`): a locked version has no plan item yet because
// the planner (`MissionPlanner.ensure`) is still trying, its answers are rejected, or its planning turn's
// budget hold was refused (`plan_budget_wait`). Pinned by `mission-plan-pending.test.ts`. It outranks
// `no_item_source` (an empty backlog while planning is not "no item source") and waits two ticks (`AFTER`
// in blocked.ts), so a first tick does not flash it.

/** The `plan_attempt` and `plan_budget_wait` fyi payloads (`MissionPlanner`) as this reason reads them. */
const PlanMark = z.object({
  plan_attempt: z.string().optional(),
  plan_budget_wait: z.string().optional(),
  reason: z.string().optional(),
  refusal: z.string().optional(),
});

/**
 * `<version>\n<rejected attempts>\n<newest reason>[\n<budget refusal>]` while the current version is `locked`
 * or `in_progress` with a spec and no plan item, else undefined. The fourth line is present when the newest
 * planner mark is a `plan_budget_wait`.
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
  const sha = version.specSha256;
  const marks = fyiPayloads(store.listEvents(missionId), PlanMark).filter(
    (m) => m.plan_attempt === sha || m.plan_budget_wait === sha,
  );
  const attempts = marks.filter((m) => m.plan_attempt === sha);
  const newest = marks.at(-1);
  const lines = [version.versionId, attempts.length, oneLine(attempts.at(-1)?.reason ?? '', 240)];
  if (newest?.plan_budget_wait === sha) lines.push(newest.refusal ?? 'day_cap');
  return lines.join('\n');
}

/** A refused planning hold: today's limits reset at 00:00 UTC; the others need the owner (a real stop). */
function budgetWaitCopy(version: string, refusal: string): { sentence: string; fix: string } {
  if (refusal === 'day_cap' || refusal === 'global_day_cap') {
    return {
      sentence: `Planning ${version} is waiting for today's spending limit: the planning turn's spend was refused (${refusal}).`,
      fix: 'Nothing to do: planning starts again on its own once the day limit resets (00:00 UTC). The owner can raise `grant.spend.usd_per_day` to start sooner.',
    };
  }
  const what =
    refusal === 'total_cap'
      ? `the mission's total budget is used up (${refusal})`
      : `its spending limits refuse the planning turn (${refusal})`;
  return {
    sentence: `Planning ${version} cannot run: ${what}.`,
    fix: 'This is a stop, not a wait: only the owner can raise the limit in the mission file (`grant.spend`) or the machine limit.',
  };
}

/** The owner-facing words for `planningDetail`'s text. */
export function planPendingCopy(detail: string | undefined): { sentence: string; fix: string } {
  const [version = 'the version', n = '0', reason = '', refusal] = (detail ?? '').split('\n');
  if (refusal !== undefined && refusal !== '') return budgetWaitCopy(version, refusal);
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
