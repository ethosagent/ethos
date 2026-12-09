import type { BacklogItem, MissionEvent } from '@ethosagent/types';
import { payloadOf } from '../event-payload';
import { ciFixes } from './ci-repair';

// Whether a done item's checked commit is on the remote's default branch yet, read from the mission's own events.
// The lander (`MissionLander`, act/land.ts) is the one writer: once per goal, when its merge succeeds or when it
// finds the commit already on the default branch (a fix item that carried it, a merge by hand), it appends an
// `fyi` `commit_landed` with refId `landedRef(goalId)`. The bridge's `landing` wait (`startWaitOf`) and the
// work row's `landing` phase (`goalPhaseOf`) read that marker. Pinned by `__tests__/landing-wait.test.ts`.

/** The `fyi` code the lander writes once a goal's checked commit is on the default branch. */
export const COMMIT_LANDED = 'commit_landed';

/** The refId of the `commit_landed` marker of goal `goalId`: one per goal (`hasEvent` dedupes). */
export const landedRef = (goalId: string): string => `landed:${goalId}`;

/** The prefix of every `landedRef`: the cheap filter `landedGoals` applies before reading a payload. */
const LANDED_REF_PREFIX = landedRef('');

/** The goal ids whose checked commit the lander saw on the default branch. */
export function landedGoals(events: readonly MissionEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'fyi' || e.refId === null || !e.refId.startsWith(LANDED_REF_PREFIX)) continue;
    const goal = payloadOf(e).goal_id;
    if (payloadOf(e).code === COMMIT_LANDED && typeof goal === 'string') out.add(goal);
  }
  return out;
}

/** True when a goal stamped `level` is one the lander lands (`MissionLander`): `verified`, or `human` (a person's accept). */
export const landableLevel = (level: string | null | undefined): boolean =>
  level === 'verified' || level === 'human';

/** True when a goal stamped `level` with `sha` has a commit the lander lands (`landableLevel` and a recorded sha). */
export const landableCommit = (
  level: string | null | undefined,
  sha: string | null | undefined,
): boolean => landableLevel(level) && typeof sha === 'string' && sha !== '';

/**
 * True while the mission's CI repair (`repairCiRed`) has a fix item for `itemId` that is not finished yet (not
 * `done`, not `rejected`): the item's commit is red and the mission is fixing it, so the work waits on the fix.
 */
export function ciFixInFlight(
  events: readonly MissionEvent[],
  backlog: readonly Pick<BacklogItem, 'id' | 'state'>[],
  itemId: string,
): boolean {
  const state = new Map(backlog.map((i) => [i.id, i.state]));
  for (const [fixId, p] of ciFixes(events)) {
    if (p.item_id !== itemId && p.root !== itemId) continue;
    const s = state.get(fixId);
    if (s !== undefined && s !== 'done' && s !== 'rejected') return true;
  }
  return false;
}
