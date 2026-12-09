import type { BacklogItem, MissionEvent, MissionStoreNoUpdate } from '@ethosagent/types';
import { payloadOf } from '../event-payload';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';

// A YOLO mission's `checks_redraft` (`MissionGoalApprover.#redraft`) cancels a goal whose drafted checks it cannot
// lock. The cancel is the mission's own, so its item goes back for a fresh goal (`createOnGoalEnded`), at most
// `REDRAFT_CAP` times; then the item stops with a blocked reason that says why (`checks_redraft_exhausted`).
// Everything here is derived from events, so it survives a restart. Pinned by `redraft-requeue.test.ts`.

/** Fresh goals an item gets after YOLO rejected its goal's checks, before it stops. */
export const REDRAFT_CAP = 2;

/** What the `goal_redraft` decision on a goal says: the refusal code and the calls the planning turn had refused. */
export interface RedraftFacts {
  code: string;
  refused: string[];
}

/** The newest `goal_redraft` decision on `goalId` (refId `goal-redraft:<goal>:<code>`), or undefined. */
export function redraftOf(
  events: readonly MissionEvent[],
  goalId: string,
): RedraftFacts | undefined {
  const prefix = `goal-redraft:${goalId}:`;
  const e = events
    .filter((x) => x.kind === 'decision' && x.refId?.startsWith(prefix) === true)
    .at(-1);
  if (e === undefined) return undefined;
  const p = payloadOf(e);
  if (p.tool !== 'goal_redraft') return undefined;
  const refused = Array.isArray(p.refused)
    ? p.refused.filter((s): s is string => typeof s === 'string')
    : [];
  return { code: e.refId?.slice(prefix.length) ?? '', refused };
}

/**
 * Why the drafted checks could not be locked, in one line: "Planning drafted no checks (3 commands refused: node -e,
 * sh -c, $(…))". The same words as goal-runner's `noChecksSummary` (mission-runner never imports goal-runner).
 */
export function redraftWhy(code: string, refused: readonly string[]): string {
  if (code === 'weak_spec') return 'the drafted checks had no strong check';
  if (code === 'lock_mismatch')
    return 'the drafted checks named a file the workspace does not have';
  if (refused.length === 0) return 'Planning drafted no checks';
  const n = refused.length;
  return `Planning drafted no checks (${n} command${n === 1 ? '' : 's'} refused: ${[...new Set(refused)].join(', ')})`;
}

/** The goal-ended payloads of `itemId`, oldest first, each with its index in `events`. */
function endsOf(
  events: readonly MissionEvent[],
  itemId: string,
): Array<{ at: number; p: Record<string, unknown> }> {
  const out: Array<{ at: number; p: Record<string, unknown> }> = [];
  events.forEach((e, at) => {
    if (e.kind !== 'goal') return;
    const p = payloadOf(e);
    if (p.code === 'goal_ended' && p.item_id === itemId) out.push({ at, p });
  });
  return out;
}

/** True when this goal end is a cancel by the mission's own `checks_redraft`. */
function isRedraftEnd(events: readonly MissionEvent[], p: Record<string, unknown>): boolean {
  return (
    p.status === 'cancelled' &&
    typeof p.goal_id === 'string' &&
    redraftOf(events, p.goal_id) !== undefined
  );
}

/**
 * How many of the item's goals ended cancelled by a YOLO redraft, each goal ONCE (a goal reported ended again, e.g.
 * by the reconcile after its item was linked to it again, is not a second redraft), leaving out `exceptGoalId`. The
 * bridge adds it to the goal port's `attempt` (as it adds `seedRequeues`), so the start after a redraft is a NEW
 * goal. Pinned by `redraft-relink.test.ts` "counts a goal that ended twice as ONE redraft".
 */
export function redraftEnds(
  events: readonly MissionEvent[],
  itemId: string,
  exceptGoalId?: string,
): number {
  const goals = new Set<string>();
  for (const { p } of endsOf(events, itemId)) {
    if (isRedraftEnd(events, p) && p.goal_id !== exceptGoalId) goals.add(String(p.goal_id));
  }
  return goals.size;
}

/** True when the item's NEWEST goal end stopped it after `REDRAFT_CAP` redrafts (`redraft_exhausted`). */
export function redraftStopped(events: readonly MissionEvent[], itemId: string): boolean {
  return endsOf(events, itemId).at(-1)?.p.redraft_exhausted === true;
}

/** The line `createOnGoalEnded` records when a redraft stops the item: "The planner drafted no checks 3 times: ...". */
export function redraftStopText(n: number, facts: RedraftFacts): string {
  if (facts.code === 'no_draft') {
    const k = facts.refused.length;
    const why =
      k === 0
        ? 'it ended without proposing checks'
        : `${k} command${k === 1 ? '' : 's'} refused: ${[...new Set(facts.refused)].join(', ')}`;
    return `The planner drafted no checks ${n} times: ${why}`;
  }
  return `The drafted checks could not be locked ${n} times: ${redraftWhy(facts.code, facts.refused)}`;
}

/**
 * When the item's NEWEST goal end is a redraft: the reason to show and brief, else undefined. A later end (a
 * failure, a seed requeue) clears it.
 */
export function lastRedraftOf(
  item: Pick<BacklogItem, 'id'>,
  events: readonly MissionEvent[],
): RedraftFacts | undefined {
  const last = endsOf(events, item.id).at(-1)?.p;
  if (last === undefined || !isRedraftEnd(events, last) || typeof last.goal_id !== 'string') {
    return undefined;
  }
  return redraftOf(events, last.goal_id);
}

/**
 * The "## Previous attempt" line after a redraft of a goal that drafted no checks: what was refused and the way that
 * works unattended. Undefined for any other item (a `weak_spec` / `lock_mismatch` redraft has its "## Checks" note).
 */
export function redraftPreviousOf(
  item: Pick<BacklogItem, 'id'>,
  events: readonly MissionEvent[],
): string | undefined {
  const facts = lastRedraftOf(item, events);
  if (facts === undefined || facts.code !== 'no_draft') return undefined;
  if (facts.refused.length === 0) {
    return 'Planning drafted no checks: call goal_propose_checks before the planning turn ends.';
  }
  const names = [...new Set(facts.refused)].join(' / ');
  return `Planning drafted no checks; commands using ${names} are refused unattended: write scripts to files with the file-write tool and run them with plain commands, and call goal_propose_checks before the planning turn ends.`;
}

/** True when no goal was linked to `itemId` (`goal_created`) after the re-queue `fyi` `refId`. */
function requeueLost(events: readonly MissionEvent[], refId: string, itemId: string): boolean {
  const at = events.findIndex((e) => e.kind === 'fyi' && e.refId === refId);
  return !events.slice(at + 1).some((e) => {
    if (e.kind !== 'goal') return false;
    const p = payloadOf(e);
    return p.code === 'goal_created' && p.item_id === itemId;
  });
}

/**
 * Repairs an item parked by a redraft cancel before the cancel re-queued it (a goal ended cancelled by
 * `checks_redraft`, the item `parked`, no later decision on it, under `REDRAFT_CAP`): it goes back to `adopted` as
 * `mission:auto` with one `fyi` (`redraft_requeued`), so the next start is a fresh goal. Returns the item ids.
 *
 * Past the cap (or `redraft_exhausted`) it stays stopped, except when the last refusal was `weak_spec` and
 * `draftStrongNow` says that goal's draft is strong under the current rule (`checkStrength`, goal-verifier spec.ts):
 * the refusal came from an older rule, so it goes back once more (one `fyi` per goal, so never a loop: a draft
 * refused under the current rule is weak now too). Pinned by redraft-requeue.test.ts "strong now".
 *
 * The move drops the ended goal's link (`clearGoal`), so the next start's goal is linked. A re-queue whose start
 * never linked a goal (no `goal_created` for the item after its `fyi`: before 2026-12-09 the kept link refused the
 * new goal and the ended goal was reported ended again, parking the item) is honoured once more, under its own
 * `fyi` (`redraft-requeue:<goal>:lost`), so at most twice per goal. Pinned by `redraft-relink.test.ts`.
 */
export function releaseRedraftParks(
  deps: {
    store: Pick<MissionStoreNoUpdate, 'listBacklog' | 'listEvents' | 'hasEvent'>;
    machine: Pick<MissionStateMachine, 'settleParkedBacklog'>;
    audit: Pick<MissionAudit, 'append'>;
    /** True when the goal's latest drafted checks hold a strong check under the current rule. */
    draftStrongNow?: (goalId: string) => boolean;
  },
  missionId: string,
): string[] {
  const parked = deps.store.listBacklog(missionId, 'parked').filter((i) => i.goalId !== null);
  if (parked.length === 0) return [];
  const events = deps.store.listEvents(missionId);
  const out: string[] = [];
  for (const item of parked) {
    const last = endsOf(events, item.id).at(-1);
    if (last === undefined || last.p.goal_id !== item.goalId || last.p.item_state !== 'parked')
      continue;
    if (!isRedraftEnd(events, last.p)) continue;
    const later = events
      .slice(last.at + 1)
      .some((e) => e.kind === 'decision' && e.refId === item.id);
    if (later) continue;
    const first = `redraft-requeue:${item.goalId}`;
    const lost =
      deps.store.hasEvent(missionId, 'fyi', first) && requeueLost(events, first, item.id);
    const refId = lost ? `${first}:lost` : first;
    if (deps.store.hasEvent(missionId, 'fyi', refId)) continue;
    const facts = redraftOf(events, String(item.goalId));
    if (facts === undefined) continue;
    // A lost re-queue was already decided; only its start went missing, so the stop it caused does not count.
    const stopped =
      !lost && (last.p.redraft_exhausted === true || redraftEnds(events, item.id) > REDRAFT_CAP);
    const strongNow =
      stopped && facts.code === 'weak_spec' && deps.draftStrongNow?.(String(item.goalId)) === true;
    if (stopped && !strongNow) continue;
    const moved = deps.machine.settleParkedBacklog(missionId, item.id, 'adopted', 'mission:auto', {
      clearGoal: true,
    });
    if (moved === null) continue;
    deps.audit.append({
      missionId,
      kind: 'fyi',
      actor: 'mission:auto',
      refStore: 'goals',
      refId,
      payload: {
        code: 'redraft_requeued',
        title: lost
          ? 'the last re-queue never started a goal; retrying with a fresh goal'
          : strongNow
            ? 'the drafted checks are strong under the current rule; retrying with a fresh goal'
            : `${redraftWhy(facts.code, facts.refused)}; retrying with a fresh goal`,
        backlog_item_id: item.id,
        goal_id: item.goalId,
      },
    });
    out.push(item.id);
  }
  return out;
}
