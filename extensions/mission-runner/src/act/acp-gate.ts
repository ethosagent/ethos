import type { MissionAudit } from '../tell/audit';
import { appendToolBlocked } from './blocked-audit';
import { type DecideMissionCallDeps, decideMissionCall } from './grant-gate';

/**
 * The slice of an ACP `session/request_permission` call the mission gate reads. Structurally what
 * `AcpGateRequest` (extensions/execution-coding-agents/src/acp-gate.ts) carries, so this package
 * imports no coding-agent package and wiring passes the real gate straight through.
 */
export interface MissionAcpRequest {
  jobId: string;
  toolCallId: string;
  toolName?: string | undefined;
  kind?: string | undefined;
  rawInput?: unknown;
  options: ReadonlyArray<{ optionId: string; kind: string }>;
}

export type MissionAcpAnswer = { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string };

export interface MissionAcpGateDeps extends Omit<DecideMissionCallDeps, 'sessionMission'> {
  /**
   * The Ethos tools an ACP call is the same as (`ethosToolsForAcpKind`, the one table in
   * execution-coding-agents). Empty: the kind is unmapped and the call is refused
   * `tool_unclassified`, except `think`.
   * Limitation: for `execute` the grant reads only `rawInput.command`, as the `terminal` tool's
   * meta does; an agent that hides the real command in another field, or runs one the mode never
   * asks about, is not seen here. This gate is a tripwire; the box is the boundary.
   */
  ethosToolsFor: (req: MissionAcpRequest) => readonly string[];
  audit: Pick<MissionAudit, 'append'>;
}

/**
 * The agent's own reject option; never an id it did not offer. No reject offered: `cancelled`.
 * Limitation: the agent labels its own options, so one it labels `reject_*` may be what an allow
 * does on its side; the box, not this label, is the boundary.
 */
function rejection(options: MissionAcpRequest['options']): MissionAcpAnswer {
  const picked =
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind === 'reject_always');
  return picked ? { outcome: 'selected', optionId: picked.optionId } : { outcome: 'cancelled' };
}

/**
 * Wraps an ACP permission policy so a coding agent working for mission `missionId` passes the SAME
 * grant decision as the mission's own tool calls (`decideMissionCall`: act guard, tool effect, level
 * classes, grant). The runner passes the id of the mission the job belongs to
 * (`AcpJobRunner.streamMission`); there is no job-to-mission lookup here to fail open.
 *
 * Order, composed in `AcpJobRunner.streamMission`: the personality's deny rules and toolset
 * (`createPersonalityGate`) wrap THIS gate, which wraps the router/auto-approve gate:
 * `personality gate -> mission gate -> inner`. A deny rule therefore refuses before the grant is
 * consulted (pinned by 'a deny rule refuses before the mission gate is consulted' in
 * `extensions/execution-coding-agents/src/__tests__/runner-mission.test.ts`, which drives the real
 * runner), and nothing past the mission gate can approve what it refused.
 *
 * Every candidate Ethos tool the ACP kind maps to must be allowed (`edit` is `write_file` and
 * `patch_file`; `delete` is `terminal` and `write_file`): the most dangerous reading decides. A kind
 * with no mapping (`other`, `search`, none) is refused `tool_unclassified`: the agent's own title
 * is never looked up in the tool table, because the agent chooses it. Only `think` is allowed, and
 * only while the mission may act at level 1 or above. A refusal appends ONE `tool_blocked` event
 * (gate `acp`) BEFORE it answers with the agent's own reject option; a throw refuses with
 * `gate_error` (fail closed).
 * `allow_always` options are never shown to the inner gate (a remembered allow would skip this gate
 * on later calls), and the guard is asked again after the inner gate answers allow, so a mission
 * stopped while a human decided is not let through. An inner answer naming an option it was not
 * offered is refused.
 * Limitation: like the personality gate, this sees only calls the agent asks permission for; a call
 * the agent's mode runs without asking is contained by the box, not by this gate.
 * Enforcer: this function plus `decideMissionCall`; pinned by `mission-acp-gate.test.ts` (the
 * probe cases: unmapped kinds, allow_always, re-check) and
 * `packages/wiring/src/__tests__/mission-acp-gate-order.test.ts`.
 */
export function createMissionAcpGate(
  deps: MissionAcpGateDeps,
): <Req extends MissionAcpRequest>(
  inner: (req: Req) => Promise<MissionAcpAnswer>,
  missionId: string,
) => (req: Req) => Promise<MissionAcpAnswer> {
  return (inner, missionId) => async (req) => {
    // The call is refused either way; a lost audit row must not turn into an allow.
    const audit = (code: string, extra: { class?: string; target?: string } = {}): void => {
      appendToolBlocked(
        deps.audit,
        missionId,
        'acp',
        req.toolName ?? req.kind ?? 'acp_tool',
        code,
        extra,
      );
    };
    try {
      if (req.kind === 'think') {
        const guarded = await deps.guard.check(missionId);
        if (!guarded.ok) {
          audit(`mission_not_actionable:${guarded.code}`);
          return rejection(req.options);
        }
        if (guarded.mission.level < 1) {
          audit('above_level');
          return rejection(req.options);
        }
      } else {
        const mapped = deps.ethosToolsFor(req);
        if (mapped.length === 0) {
          audit('tool_unclassified');
          return rejection(req.options);
        }
        for (const toolName of mapped) {
          const decision = await decideMissionCall(
            { guard: deps.guard, meta: deps.meta, sessionMission: () => missionId },
            { sessionId: req.jobId, toolName, args: req.rawInput },
          );
          if (decision.verdict === 'refuse') {
            audit(decision.code, decision);
            return rejection(req.options);
          }
        }
      }
    } catch {
      audit('gate_error');
      return rejection(req.options);
    }
    const offered = req.options.filter((o) => o.kind !== 'allow_always');
    const answer = await inner({ ...req, options: offered });
    if (answer.outcome !== 'selected') return answer;
    const chosen = offered.find((o) => o.optionId === answer.optionId);
    if (chosen === undefined) {
      audit('option_not_offered');
      return rejection(req.options);
    }
    if (chosen.kind.startsWith('allow')) {
      try {
        const again = await deps.guard.check(missionId);
        if (!again.ok) {
          audit(`mission_not_actionable:${again.code}`);
          return rejection(req.options);
        }
      } catch {
        audit('gate_error');
        return rejection(req.options);
      }
    }
    return answer;
  };
}
