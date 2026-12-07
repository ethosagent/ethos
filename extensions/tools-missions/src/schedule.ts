import type { MissionActor, Tool, ToolContext } from '@ethosagent/types';
import { inputInvalid, missionActor } from './shared';
import { refuseIfTainted } from './taint';

/**
 * `mission_schedule`: a mission asks to be woken again at a later time (plan missions 4.7).
 *
 * The tool validates its input and reports; `MissionSchedulePort.schedule` is one call that does
 * the rest. Guarantees and their enforcers:
 * - "No more than `self_schedule.max_pending` self-wakes are waiting", "no wake lands after
 *   `stop.ends_on`" (read in `cadence.timezone`, else the host zone), "a wake is queued only when
 *   its budget hold is made, once, as `wake:<id>`": `WakeQueue.enqueue` for a `self` request
 *   (extensions/mission-runner/src/act/wake-queue.ts); pinned by
 *   extensions/mission-runner/src/__tests__/mission-self-wake.test.ts.
 * - "Two concurrent calls cannot both pass the count check": `createWakeRuntime.enqueue` runs the
 *   queue under the mission write lock (packages/wiring/src/compose-missions-wake.ts); pinned by
 *   packages/wiring/src/__tests__/compose-missions-self-wake.test.ts, "two concurrent schedules".
 * - "A tainted run cannot schedule": core refuses the call first (`RUN_SCOPED_SCHEDULERS`,
 *   packages/core/src/agent-loop/stages/per-call-enforcement.ts, pinned by
 *   packages/core/src/__tests__/downgrade-derived-runs.test.ts, "refuses mission_schedule ...");
 *   this tool also calls `refuseIfTainted` (pinned by "refuses in a tainted run").
 * - `at` is a full ISO instant, at most 7 days ahead, and the reason loses control and format
 *   characters: checked here first and again by the queue, which is the boundary
 *   (`WakeQueue.#enqueueSelf`, `cleanReason`; pinned by mission-self-wake-bounds.test.ts).
 * Limitations: the hold is made at booking, so its spend counts against the day it was BOOKED, not
 * the day the wake fires (a week of bookings can sit on one day's cap), and it lives until one hour
 * past `at`. A claim never trusts a hold that has expired or been released: it reserves afresh,
 * which can be refused (`WakeQueue.claim` records `refused`; mission-self-wake-bounds.test.ts,
 * "an expired hold is not reused").
 */

/**
 * The furthest `at` may be. A copy of `MAX_SELF_WAKE_AHEAD_MS` in the mission-runner's wake queue
 * (this package does not import it); the queue enforces its own copy.
 */
const MAX_SELF_WAKE_AHEAD_MS = 7 * 24 * 60 * 60 * 1000;
/** A full ISO 8601 date-time with seconds and an offset or `Z`. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
/** Control, format (bidi marks, zero-width), line and paragraph separator characters. */
const UNSAFE_REASON_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

export interface MissionSchedulePort {
  /**
   * Queue a `self` wake for `at` (ISO): the charter limits, the budget hold and the enqueue, as one
   * step under the write lock. A refusal carries the queue's code (`max_pending`, `past_ends_on`,
   * `budget_refused`, `scheduling_not_enabled`, `mission_not_active`, ...), or `busy` when the lock
   * stayed busy.
   */
  schedule(input: {
    missionId: string;
    actor: MissionActor;
    at: string;
    reason: string;
  }): Promise<{ ok: true; wakeupId: string } | { ok: false; code: string }>;
}

export interface MissionScheduleDeps {
  schedule: MissionSchedulePort;
  /** The calling mission, or `null` when the session is not a mission's. */
  resolveMission(ctx: ToolContext): Promise<{ missionId: string } | null>;
  now?: () => number;
}

const refuse = (error: string) => ({ ok: false as const, code: 'not_available' as const, error });

export function createMissionScheduleTool(
  deps: MissionScheduleDeps,
): Tool<{ at?: unknown; reason?: unknown }> {
  return {
    name: 'mission_schedule',
    description:
      'Ask to be woken again at a later time, with a reason. Limited by the mission charter: a few wakes at once, none after the end date, and each must fit the budget.',
    toolset: 'missions',
    maxResultChars: 1_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['at', 'reason'],
      properties: {
        at: { type: 'string', description: 'When to wake, an ISO 8601 date and time' },
        reason: { type: 'string', description: 'Why, in one sentence' },
      },
    },
    async execute(args, ctx) {
      const tainted = refuseIfTainted();
      if (tainted !== null) return tainted;
      const { at, reason } = args;
      const when = typeof at === 'string' && ISO_INSTANT.test(at) ? new Date(at) : null;
      if (when === null || Number.isNaN(when.getTime())) {
        return inputInvalid(
          'at must be a full ISO 8601 date and time with an offset or Z, like 2027-01-12T09:00:00Z',
          'at',
        );
      }
      const clean =
        typeof reason === 'string' ? reason.replace(UNSAFE_REASON_CHARS, ' ').trim() : '';
      if (clean === '' || (reason as string).length > 500) {
        return inputInvalid('reason must be 1 to 500 characters', 'reason');
      }
      const now = (deps.now ?? Date.now)();
      if (when.getTime() <= now) return inputInvalid('at must be in the future', 'at');
      if (when.getTime() > now + MAX_SELF_WAKE_AHEAD_MS) {
        return inputInvalid('at must be within 7 days from now', 'at');
      }
      const mission = await deps.resolveMission(ctx);
      if (mission === null) return refuse('no_mission');
      const iso = when.toISOString();
      const queued = await deps.schedule.schedule({
        missionId: mission.missionId,
        actor: missionActor(mission.missionId),
        at: iso,
        reason: clean,
      });
      if (!queued.ok) return refuse(queued.code);
      return { ok: true, value: `Scheduled a wake for ${iso}.`, structured: { at: iso } };
    },
  };
}
