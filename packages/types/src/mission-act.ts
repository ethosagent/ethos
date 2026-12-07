/**
 * Mission Act metadata: what a tool call does to the outside world, declared as a table keyed by
 * tool name so no field is added to the frozen `Tool` contract (plan missions, D-P2-11). Zero
 * dependencies (contracts layer). Not on the section VII roster.
 */
import type { MissionActionClass } from './mission';

/**
 * The classes the grant gate reasons about: `MissionActionClass` (which already holds `git_push` and
 * `git_merge` since the store's v3 migration) plus any gate-only class. The union is kept so the
 * gate can name a class before the ledger stores it.
 */
export type MissionGateClass = MissionActionClass | 'git_push' | 'git_merge';

/** What the grant gate learns from a call's arguments: the class of effect, its target, its cost. */
export interface MissionCallEffect {
  class: MissionGateClass;
  /**
   * `github:<org>/<repo>`, `git:<abs-path>`, `deploy:vercel:<project>`,
   * `deploy:local:<port>:<compose>`, `service:<name>` or `workspace:<goalId>`.
   */
  target: string;
  usd?: number;
}

export type MissionToolEffect =
  /** Sandbox-local or read-only: allowed at level 1 and above, refused at level 0. */
  | { effect: 'none' }
  /** Always refused inside a mission, with this code (the action goes through a mission tool). */
  | { effect: 'refuse'; code: string }
  /** Judged against the grant: the call's own arguments name the class and the target. */
  | {
      effect: 'class';
      classOf(args: Record<string, unknown>): MissionCallEffect | { refuse: string };
    };

/**
 * What a mission's grant says about a call the danger predicate would otherwise ASK about:
 * `allow` (the predicate returns `null`), `refuse` (it returns `out of mission grant: <why>`) or
 * `pass` (not a mission call, or no opinion: the predicate returns what it always did).
 * Produced by `MissionAutoDecider.answer` (extensions/mission-runner/src/yolo.ts), consumed by
 * `createDangerPredicate` (packages/wiring/src/danger-predicate.ts).
 */
export const MISSION_ASKED_PREFIX = 'the owner has been asked: ';

export type MissionAskVerdict =
  | { verdict: 'allow' }
  | { verdict: 'refuse'; why: string }
  /**
   * A standard-mode mission asked its owner (`MissionDecisionService.ask`, non-blocking) and the call
   * is refused for now. The predicate returns `the owner has been asked: <why>`; it is never an
   * "out of mission grant" refusal. YOLO never produces it (`mission-yolo-never-waits.test.ts`).
   */
  | { verdict: 'asked'; why: string }
  | { verdict: 'pass' };

export type MissionToolMetaTable = Readonly<Record<string, MissionToolEffect>>;

export type MissionWakeTrigger =
  | { kind: 'github'; hook: string; event: string }
  | { kind: 'git'; event: string }
  | { kind: 'watch'; url: string };

/** What an event source (watcher, webhook, post-receive hook) asks the wake-up queue for. */
export interface MissionEventWakeRequest {
  missionId: string;
  source: 'event';
  reason: string;
  /** Which charter trigger the event claims to be; the queue refuses one the charter does not list. */
  trigger: MissionWakeTrigger;
  /** The sender's delivery id or a stable event name; a repeat of the same ref is not queued twice. */
  eventRef?: string;
}

/**
 * A mission asking to be woken again (`mission_schedule`). `at` is the not-before instant (ISO 8601);
 * the queue refuses it past the charter's `self_schedule.max_pending` and `stop.ends_on` and when
 * the budget hold fails (`WakeQueue.enqueue`, pinned by `mission-self-wake.test.ts`).
 */
export interface MissionSelfWakeRequest {
  missionId: string;
  source: 'self';
  reason: string;
  at: string;
}

export type MissionWakeRequest = MissionEventWakeRequest | MissionSelfWakeRequest;

export type MissionWakeEnqueueResult =
  | { ok: true; wakeupId: string; duplicate: boolean }
  | {
      ok: false;
      code:
        | 'mission_not_found'
        | 'mission_not_active'
        | 'event_not_in_charter'
        | 'scheduling_not_enabled'
        | 'max_pending'
        | 'too_many_pending'
        | 'past_ends_on'
        | 'bad_at'
        | 'at_in_past'
        | 'at_too_far'
        | 'budget_refused';
    };

/**
 * The only door from an event source to a mission: `WakeQueue.enqueue`
 * (extensions/mission-runner/src/act/wake-queue.ts) implements it. A source holds this port, never the
 * store, so it cannot run a turn or spend money; the queue's `claim` reserves budget first.
 */
export interface MissionWakePort {
  enqueue(req: MissionWakeRequest): Promise<MissionWakeEnqueueResult>;
}
