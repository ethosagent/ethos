import { redactString } from '@ethosagent/safety-redact';
import type { BacklogItem, MissionActor, MissionEvent, MissionStore } from '@ethosagent/types';
import { clip } from './state-reason';
import type { MissionAudit } from './tell/audit';

// The one move out of `failed`: back to `adopted`, with a `decision` event of `retry`. Split out of
// `state-machine.ts` (size gate); called only by `MissionStateMachine.decideIdea` (the owner) and
// `.retryByMission` (YOLO), which stay the two public doors. Pinned by `retry-item.test.ts`.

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
  try {
    const p: unknown = JSON.parse(payloadJson);
    return typeof p === 'object' && p !== null && Reflect.get(p, 'decision') === 'retry';
  } catch {
    return false;
  }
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
