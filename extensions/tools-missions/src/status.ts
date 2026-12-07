import type { Tool, ToolContext } from '@ethosagent/types';

/**
 * `mission_status` (read-only) and `mission_report` (queues a report; never sends one).
 *
 * Guarantees and their enforcers:
 * - "Status text is the one rendered sentence, with no internal words": the sentence is whatever
 *   `MissionStatusPort.statusOf` returns, which wiring binds to `renderMissionStatus`
 *   (extensions/mission-runner/src/tell/status.ts, pinned by `mission-status-copy.test.ts`); this
 *   tool adds only its own fixed refusal text, checked for the same banned words in
 *   `__tests__/mission-status.test.ts`.
 * - "mission_status writes nothing": `MissionStatusPort` has one read method ("is read-only").
 * - "mission_report does not send": it calls `MissionReportPort.queue`, and the package has no
 *   channel dependency; delivery is the reporter's (extensions/mission-runner/src/tell/reporter.ts)
 *   ("queues a report through the port and sends nothing itself").
 */

export interface MissionStatusPort {
  /** The rendered status of `missionId`, or of the calling personality's mission when absent; `null` when none. */
  statusOf(
    ctx: ToolContext,
    missionId?: string,
  ): Promise<{ sentence: string; verb: string | null } | null>;
}

export interface MissionReportPort {
  /** Queue a report for the owner; the reporter delivers it on its own schedule. */
  queue(input: {
    missionId: string;
    sessionKey: string;
  }): Promise<{ queued: true } | { queued: false; code: string }>;
}

const MISSION_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const badId = (): { ok: false; code: 'input_invalid'; error: string; field: string } => ({
  ok: false,
  code: 'input_invalid',
  error: 'mission_id is not a valid mission id',
  field: 'mission_id',
});

export function createMissionStatusTool(deps: {
  status: MissionStatusPort;
}): Tool<{ mission_id?: unknown }> {
  return {
    name: 'mission_status',
    description:
      "Say where a mission stands, in one sentence. Without mission_id it answers for this personality's mission.",
    toolset: 'missions',
    maxResultChars: 1_000,
    capabilities: {},
    schema: {
      type: 'object',
      properties: { mission_id: { type: 'string', description: 'The mission id (optional)' } },
    },
    async execute(args, ctx) {
      const id = args.mission_id;
      if (id !== undefined && (typeof id !== 'string' || !MISSION_ID.test(id))) return badId();
      const s = await deps.status.statusOf(ctx, id);
      if (s === null) return { ok: false, code: 'not_available', error: 'No mission found.' };
      return { ok: true, value: s.sentence, structured: { verb: s.verb } };
    },
  };
}

export function createMissionReportTool(deps: {
  reports: MissionReportPort;
}): Tool<{ mission_id?: unknown }> {
  return {
    name: 'mission_report',
    description:
      'Ask for a progress report on a mission. The report is queued and arrives with the next update; nothing is sent right now.',
    toolset: 'missions',
    maxResultChars: 1_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['mission_id'],
      properties: { mission_id: { type: 'string', description: 'The mission id' } },
    },
    async execute(args, ctx) {
      const id = args.mission_id;
      if (typeof id !== 'string' || !MISSION_ID.test(id)) return badId();
      const out = await deps.reports.queue({ missionId: id, sessionKey: ctx.sessionKey });
      return out.queued
        ? { ok: true, value: 'Report queued. It will arrive with the next update.' }
        : { ok: false, code: 'not_available', error: `report not queued: ${out.code}` };
    },
  };
}
