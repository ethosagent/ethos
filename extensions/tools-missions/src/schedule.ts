import type { Tool, ToolContext } from '@ethosagent/types';
import { inputInvalid } from './shared';
import { refuseIfTainted } from './taint';

/**
 * `mission_schedule`: a mission asks to be woken again at a later time (plan missions 4.7).
 *
 * Guarantees and their enforcers:
 * - "No more than `self_schedule.max_pending` self-wakes are waiting": `execute` compares
 *   `MissionSchedulePort.pendingCount` with `limits().maxPending` before anything is reserved or
 *   queued; pinned by `__tests__/mission-schedule.test.ts`, "refuses past max_pending".
 * - "No wake lands after `stop.ends_on`": the calendar date of `at` (UTC) is compared with
 *   `limits().endsOn`; pinned by "refuses past ends_on".
 * - "A wake is queued only when its budget is reserved": `reserve` runs before `enqueue`, and a
 *   refused reservation queues nothing; pinned by "refuses when the budget reservation fails". A
 *   queue refusal releases the hold ("releases the hold when the queue refuses").
 * - "A tainted run cannot schedule": core refuses the call first (`RUN_SCOPED_SCHEDULERS`,
 *   packages/core/src/agent-loop/stages/per-call-enforcement.ts, pinned by
 *   packages/core/src/__tests__/downgrade-derived-runs.test.ts, "refuses mission_schedule ...");
 *   this tool also calls `refuseIfTainted` (pinned by "refuses in a tainted run").
 * Limitations: the count check, the reservation and the enqueue are separate port calls, so two
 * concurrent calls can both pass the count check; the port's owner must serialize them (the wake
 * queue's write lock). `at` is read as an absolute instant and `ends_on` against its UTC date, not
 * the charter's `cadence.timezone`. Nothing registers this tool or binds the port yet
 * (packages/wiring); until it does the tool is not callable by a mission.
 */

export interface MissionScheduleLimits {
  /** The charter's `self_schedule.max_pending`. */
  maxPending: number;
  /** The charter's `stop.ends_on`, `YYYY-MM-DD`. */
  endsOn: string;
}

export interface MissionSchedulePort {
  /** The charter's limits for the mission; `null` when it has no readable charter or no `self_schedule`. */
  limits(missionId: string): Promise<MissionScheduleLimits | null>;
  /** How many self-scheduled wakes are waiting. */
  pendingCount(missionId: string): Promise<number>;
  /** Reserve the budget one woken turn needs (`MissionBudget.reserve`). */
  reserve(missionId: string): Promise<{ ok: true; holdId: string } | { ok: false; code: string }>;
  release(holdId: string): Promise<void>;
  /** Queue a `self` wake (`WakeQueue.enqueue`, source `self`) for `at`. */
  enqueue(input: {
    missionId: string;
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
      const when = typeof at === 'string' ? new Date(at) : null;
      if (when === null || Number.isNaN(when.getTime())) {
        return inputInvalid('at is not a valid date and time', 'at');
      }
      if (typeof reason !== 'string' || reason.trim() === '' || reason.length > 500) {
        return inputInvalid('reason must be 1 to 500 characters', 'reason');
      }
      if (when.getTime() <= (deps.now ?? Date.now)()) {
        return inputInvalid('at must be in the future', 'at');
      }
      const mission = await deps.resolveMission(ctx);
      if (mission === null) return refuse('no_mission');
      const { schedule } = deps;
      const limits = await schedule.limits(mission.missionId);
      if (limits === null) return refuse('scheduling_not_enabled');
      const iso = when.toISOString();
      if (iso.slice(0, 10) > limits.endsOn) return refuse('past_ends_on');
      if ((await schedule.pendingCount(mission.missionId)) >= limits.maxPending) {
        return refuse('max_pending');
      }
      const hold = await schedule.reserve(mission.missionId);
      if (!hold.ok) return refuse('budget_refused');
      const queued = await schedule.enqueue({
        missionId: mission.missionId,
        at: iso,
        reason: reason.trim(),
      });
      if (!queued.ok) {
        await schedule.release(hold.holdId);
        return refuse(queued.code);
      }
      return { ok: true, value: `Scheduled a wake for ${iso}.`, structured: { at: iso } };
    },
  };
}
