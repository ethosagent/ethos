import { redactString } from '@ethosagent/safety-redact';
import type { BacklogItem, MissionActor, MissionEvent, MissionStore } from '@ethosagent/types';
import { redraftStopped } from './act/redraft';
import { isOwnerActor } from './actor';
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
  const tool = last === undefined ? undefined : payloadField(last.payloadJson, 'tool');
  // A split item (`splitFailedItem`) is replaced by its parts, which block the version in its place.
  return last?.actor === 'mission:auto' && (tool === ITEM_SKIP_TOOL || tool === ITEM_SPLIT_TOOL);
}

/** The `tool` of the mission's split of a failed item into smaller plan items (`splitFailedItem`, plan D2). */
export const ITEM_SPLIT_TOOL = 'item_split';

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
  return rejectFailedItem(deps, missionId, itemId, reason, {
    tool: ITEM_SKIP_TOOL,
    via: true,
    fyi: (title) => ({
      code: 'item_skipped',
      title: `Skipped "${title}": the version goes on without it`,
    }),
  });
}

/**
 * The mission's split of a `failed` item it diagnosed as too big (plan D2, `splitItem` in act/split-item.ts, which
 * inserted the parts first): `failed` to `rejected` in ONE transaction with a `decision` by `mission:auto`
 * (`decision` `reject`, tool `item_split`, `via` `mission_yolo` under YOLO only, the part ids) and an `fyi`
 * (`item_split`). The item then no longer blocks its version (`skippedByMission`); its parts do. Same throws as
 * `skipFailedItem`. Called only by `MissionStateMachine.splitByMission`; pinned by `split-item.test.ts`.
 */
export function splitFailedItem(
  deps: RetryDeps,
  missionId: string,
  itemId: string,
  reason: string,
  split: { parts: string[]; yolo: boolean },
): BacklogItem {
  return rejectFailedItem(deps, missionId, itemId, reason, {
    tool: ITEM_SPLIT_TOOL,
    via: split.yolo,
    extra: { parts: split.parts },
    fyi: (title) => ({
      code: 'item_split',
      title: `Split "${title}" into ${split.parts.length} smaller items`,
      parts: split.parts,
    }),
  });
}

function rejectFailedItem(
  deps: RetryDeps,
  missionId: string,
  itemId: string,
  reason: string,
  how: {
    tool: string;
    via: boolean;
    extra?: Record<string, unknown>;
    fyi: (title: string) => Record<string, unknown>;
  },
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
        tool: how.tool,
        ...(how.via ? { via: 'mission_yolo' } : {}),
        item_id: itemId,
        title: item.title,
        reason: note,
        ...how.extra,
      },
    });
    const fyi = how.fyi(item.title);
    audit.append({
      missionId,
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId: `${String(fyi.code).replace('_', '-')}:${itemId}:${event.id}`,
      payload: {
        ...fyi,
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

/** The `tool` of the mission's Ethos-bug park (`parkFailedItem`, plan D1). */
export const ETHOS_BUG_PARK = 'ethos_bug';

/** True when the item's NEWEST `decision` is the mission's Ethos-bug park: an owner may then retry it from `parked`. */
export function parkedAsEthosBug(events: readonly MissionEvent[], itemId: string): boolean {
  const last = events.filter((e) => e.kind === 'decision' && e.refId === itemId).at(-1);
  return (
    last?.actor === 'mission:auto' && payloadField(last.payloadJson, 'tool') === ETHOS_BUG_PARK
  );
}

/**
 * The mission parks a `failed` item it diagnosed as an Ethos bug (plan D1): `failed` to `parked` in ONE
 * transaction with a `decision` by `mission:auto` (`decision` `park`, tool `ethos_bug`, the summary), so the
 * version cannot be achieved without it and nothing retries it until the owner does (`retryFailedItem`
 * accepts this park from an owner). Throws `mission_not_found`, `illegal_transition` and
 * `backlog_item_not_found`. Called only by `MissionStateMachine.parkByMission`; pinned by `diagnose-item.test.ts`.
 */
export function parkFailedItem(
  deps: RetryDeps,
  missionId: string,
  itemId: string,
  summary: string,
): BacklogItem {
  const { store, audit } = deps;
  const note = clip(redactString(summary, deps.redactPatterns));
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
        decision: 'park',
        tool: ETHOS_BUG_PARK,
        reason_code: 'ethos_bug',
        item_id: itemId,
        title: item.title,
        reason: note,
      },
    });
    const moved = store.setBacklogState(itemId, 'parked', event.id);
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
    // The owner's Retry after an Ethos-bug park (plan D1) or a redraft stop (`checks_redraft_exhausted`, whose
    // blocked reason tells the owner to retry) is the one way out of that `parked`.
    const ownerPark =
      item.state === 'parked' &&
      isOwnerActor({ id: actor }) &&
      (parkedAsEthosBug(store.listEvents(missionId), itemId) ||
        redraftStopped(store.listEvents(missionId), itemId));
    if (item.state !== 'failed' && !ownerPark) {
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
