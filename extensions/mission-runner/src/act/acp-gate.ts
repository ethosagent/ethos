import type { MissionActor } from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';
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
  /** The mission a job belongs to (`mission:<id>` job origin), or `null` for any other job. */
  missionForJob: (jobId: string) => string | null | Promise<string | null>;
  /**
   * The Ethos tools an ACP call is the same as (`ethosToolsForAcpKind`, the one table in
   * execution-coding-agents). Empty: the agent's own tool name is classified instead.
   */
  ethosToolsFor: (req: MissionAcpRequest) => readonly string[];
  audit: Pick<MissionAudit, 'append'>;
}

const FIELD_MAX = 200;
const clip = (s: string): string => (s.length > FIELD_MAX ? s.slice(0, FIELD_MAX) : s);

/** The agent's own reject option; never an id it did not offer. No reject offered: `cancelled`. */
function rejection(options: MissionAcpRequest['options']): MissionAcpAnswer {
  const picked =
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind === 'reject_always');
  return picked ? { outcome: 'selected', optionId: picked.optionId } : { outcome: 'cancelled' };
}

/**
 * Wraps an ACP permission policy so a coding agent working for a mission passes the SAME grant
 * decision as the mission's own tool calls (`decideMissionCall`: act guard, tool effect, level
 * classes, grant). A job that is not a mission's goes straight to `inner`.
 *
 * Order, by composition in wiring (`registerAcpJobRunners`): the personality's deny rules and
 * toolset (`createPersonalityGate`) wrap THIS gate, which wraps the router/auto-approve gate:
 * `personality gate -> mission gate -> inner`. A deny rule therefore refuses before the grant is
 * consulted, and nothing past the mission gate can approve what it refused.
 *
 * Every candidate Ethos tool the ACP kind maps to must be allowed (`edit` is `write_file` and
 * `patch_file`; `delete` is `terminal` and `write_file`): the most dangerous reading decides. An
 * unmapped kind (`think`, `other`, none) is classified by the agent's tool name, so an unknown name
 * is `tool_unclassified`. A refusal appends ONE `tool_blocked` event (gate `acp`) BEFORE it answers
 * with the agent's own reject option; a throw refuses with `gate_error` (fail closed).
 * Limitation: like the personality gate, this sees only calls the agent asks permission for; a call
 * the agent's mode runs without asking is contained by the box, not by this gate.
 * Enforcer: this function plus `decideMissionCall`; pinned by `mission-acp-gate.test.ts` and
 * `packages/wiring/src/__tests__/mission-acp-gate-order.test.ts`.
 */
export function createMissionAcpGate(
  deps: MissionAcpGateDeps,
): <Req extends MissionAcpRequest>(
  inner: (req: Req) => Promise<MissionAcpAnswer>,
) => (req: Req) => Promise<MissionAcpAnswer> {
  return (inner) => async (req) => {
    let missionId: string | null;
    try {
      missionId = await deps.missionForJob(req.jobId);
    } catch {
      return rejection(req.options);
    }
    if (missionId === null) return inner(req);
    const known = missionId;
    const audit = (code: string, extra: { class?: string; target?: string } = {}): void => {
      try {
        deps.audit.append({
          missionId: known,
          kind: 'tool_blocked',
          actor: `mission:${known}` as MissionActor,
          payload: {
            tool: clip(req.toolName ?? req.kind ?? 'acp_tool'),
            class: extra.class ?? null,
            target: extra.target === undefined ? null : clip(extra.target),
            code,
            gate: 'acp',
          },
        });
      } catch {
        // The call is refused either way; a lost audit row must not turn into an allow.
      }
    };
    try {
      const mapped = deps.ethosToolsFor(req);
      const names = mapped.length > 0 ? mapped : [req.toolName ?? ''];
      for (const toolName of names) {
        const decision = await decideMissionCall(
          { guard: deps.guard, meta: deps.meta, sessionMission: () => known },
          { sessionId: req.jobId, toolName, args: req.rawInput },
        );
        if (decision.verdict === 'refuse') {
          audit(decision.code, decision);
          return rejection(req.options);
        }
      }
    } catch {
      audit('gate_error');
      return rejection(req.options);
    }
    return inner(req);
  };
}
