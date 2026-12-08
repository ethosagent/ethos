import { redactString } from '@ethosagent/safety-redact';
import type { BacklogItem, MissionActor, MissionEvent, MissionStore } from '@ethosagent/types';
import { clip } from './state-reason';
import type { MissionAudit } from './tell/audit';

// The two moves out of `failed`: back to `adopted`, with a `decision` event of `retry` (called only by
// `MissionStateMachine.decideIdea`, the owner, and `.retryByMission`, YOLO), or YOLO's skip to `rejected`
// (`skipFailedItem`, called only by `.skipByMission`). Split out of `state-machine.ts` (size gate).
// Pinned by `retry-item.test.ts` and `skip-item.test.ts`.

type RetryStore = Pick<
  MissionStore,
  'atomic' | 'getMission' | 'listBacklog' | 'listEvents' | 'setBacklogState'
>;

export interface RetryDeps {
  store: RetryStore;
  audit: Pick<MissionAudit, 'append'>;
  redactPatterns?: string[];
}

/** Automatic retries an item gets under YOLO, so three goal runs in all. */
export const AUTO_RETRIES = 2;

/** How many times an item was retried: `auto` by the mission, `total` by anyone. Reads `decision` events only. */
export function retryCounts(
  events: readonly MissionEvent[],
  itemId: string,
): { total: number; auto: number } {
  let total = 0;
  let auto = 0;
  for (const e of events) {
    if (e.kind !== 'decision' || e.refId !== itemId || !isRetry(e.payloadJson)) continue;
    total += 1;
    if (e.actor === 'mission:auto') auto += 1;
  }
  return { total, auto };
}

function isRetry(payloadJson: string): boolean {
  return payloadField(payloadJson, 'decision') === 'retry';
}

function payloadField(payloadJson: string, key: string): unknown {
  try {
    const p: unknown = JSON.parse(payloadJson);
    return typeof p === 'object' && p !== null ? Reflect.get(p, key) : undefined;
  } catch {
    return undefined;
  }
}

/** The `tool` of a YOLO skip: on a goal's review decision (skip requested) and on the item's own skip. */
export const ITEM_SKIP_TOOL = 'item_skip';

/**
 * True when the item's NEWEST `decision` event is the mission's own skip (`skipFailedItem`): the item is `rejected`
 * by `mission:auto` with tool `item_skip`. A later owner decision (a retry) makes it false again. The one predicate
 * `MissionVersions.achieve` reads to exempt an item from blocking its version (owner decision 3).
 */
export function skippedByMission(events: readonly MissionEvent[], itemId: string): boolean {
  const last = events.filter((e) => e.kind === 'decision' && e.refId === itemId).at(-1);
  return (
    last?.actor === 'mission:auto' && payloadField(last.payloadJson, 'tool') === ITEM_SKIP_TOOL
  );
}

/**
 * True when the mission asked to skip the item whose goal is `goalId` (`MissionGoalApprover`: a `decision` by
 * `mission:auto` on the goal with tool `item_skip`). `retryFailedItems` then skips the failed item instead of retrying it.
 */
export function skipRequested(events: readonly MissionEvent[], goalId: string): boolean {
  return events.some(
    (e) =>
      e.kind === 'decision' &&
      e.actor === 'mission:auto' &&
      payloadField(e.payloadJson, 'tool') === ITEM_SKIP_TOOL &&
      payloadField(e.payloadJson, 'target') === goalId,
  );
}

/**
 * YOLO's skip (owner decision 3): `failed` to `rejected` in ONE transaction with a `decision` event by `mission:auto`
 * (`decision` `reject`, tool `item_skip`, the reason) and a loud `fyi` (`item_skipped`), so the version goes on
 * without the item (`skippedByMission`). Throws `mission_not_found`, `illegal_transition` (terminal mission, or an
 * item that is not `failed`) and `backlog_item_not_found`. Who may call is the caller's check
 * (`MissionStateMachine.skipByMission`). Pinned by `skip-item.test.ts`.
 */
export function skipFailedItem(
  deps: RetryDeps,
  missionId: string,
  itemId: string,
  reason: string,
): BacklogItem {
  const { store, audit } = deps;
  const note = clip(redactString(reason, deps.redactPatterns));
  return store.atomic(() => {
    const mission = store.getMission(missionId);
    if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
    if (mission.state === 'stopped' || mission.state === 'ended') {
      throw new Error(`illegal_transition: ${mission.state} is terminal`);
    }
    const item = store.listBacklog(missionId).find((i) => i.id === itemId);
    if (item === undefined) throw new Error(`backlog_item_not_found: ${itemId}`);
    if (item.state !== 'failed') {
      throw new Error(`illegal_transition: item ${itemId} is ${item.state}, not failed`);
    }
    const event = audit.append({
      missionId,
      kind: 'decision',
      actor: 'mission:auto',
      refStore: 'missions',
      refId: itemId,
      ...(item.decisionEventId !== null ? { parentId: item.decisionEventId } : {}),
      payload: {
        decision: 'reject',
        tool: ITEM_SKIP_TOOL,
        via: 'mission_yolo',
        item_id: itemId,
        title: item.title,
        reason: note,
      },
    });
    audit.append({
      missionId,
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId: `item-skipped:${itemId}:${event.id}`,
      payload: {
        code: 'item_skipped',
        title: `Skipped "${item.title}": the version goes on without it`,
        reason: note,
        backlog_item_id: itemId,
        ...(item.goalId !== null ? { goal_id: item.goalId } : {}),
      },
    });
    const moved = store.setBacklogState(itemId, 'rejected', event.id);
    if (moved === null) throw new Error(`backlog_item_not_found: ${itemId}`);
    return moved;
  });
}

/**
 * `failed` to `adopted` in ONE transaction: a `decision` event (`payload.decision` `retry`, child of
 * the item's last decision) and the item's new state, its goal cleared so the next goal is a new
 * one and the old goal's end can never touch the item again. The rank is kept, so the item runs
 * before later-ranked ones. Throws `mission_not_found`, `illegal_transition` (terminal mission, or
 * an item that is not `failed`), `backlog_item_not_found`, and `retry_limit` for `mission:auto`
 * once it retried the item `AUTO_RETRIES` times. Who may call is the caller's check.
 */
export function retryFailedItem(
  deps: RetryDeps,
  missionId: string,
  itemId: string,
  actor: MissionActor,
  reason: string | undefined,
): BacklogItem {
  const { store, audit } = deps;
  const note = reason === undefined ? undefined : clip(redactString(reason, deps.redactPatterns));
  return store.atomic(() => {
    const mission = store.getMission(missionId);
    if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
    if (mission.state === 'stopped' || mission.state === 'ended') {
      throw new Error(`illegal_transition: ${mission.state} is terminal`);
    }
    const item = store.listBacklog(missionId).find((i) => i.id === itemId);
    if (item === undefined) throw new Error(`backlog_item_not_found: ${itemId}`);
    if (item.state !== 'failed') {
      throw new Error(`illegal_transition: item ${itemId} is ${item.state}, not failed`);
    }
    const spent = retryCounts(store.listEvents(missionId), itemId).auto;
    if (actor === 'mission:auto' && spent >= AUTO_RETRIES) {
      throw new Error(`retry_limit: item ${itemId} was already retried ${AUTO_RETRIES} times`);
    }
    const event = audit.append({
      missionId,
      kind: 'decision',
      actor,
      refStore: 'missions',
      refId: itemId,
      ...(item.decisionEventId !== null ? { parentId: item.decisionEventId } : {}),
      payload: {
        decision: 'retry',
        item_id: itemId,
        title: item.title,
        ...(note !== undefined && note !== '' ? { reason: note } : {}),
      },
    });
    const moved = store.setBacklogState(itemId, 'adopted', event.id, null);
    if (moved === null) throw new Error(`backlog_item_not_found: ${itemId}`);
    return moved;
  });
}
