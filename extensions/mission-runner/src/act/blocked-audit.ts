import type { MissionActor } from '@ethosagent/types';
import type { AppendEventInput } from '../tell/audit';
import { clipText } from './text-limits';

/** The one method of `MissionAudit` the gates call (what `appendToolBlocked` and `missionFetch` write through). */
export interface AuditSink {
  append(input: AppendEventInput): unknown;
}

/** Longest tool name or target the `tool_blocked` payload keeps (model-supplied text). */
const AUDIT_FIELD_MAX = 200;
const clip = (s: string): string => clipText(s, AUDIT_FIELD_MAX);

/**
 * The one `tool_blocked` audit row the mission gates write (`grant-gate.ts`, `acp-gate.ts`, and
 * `missionFetch` in `network.ts` with `gate: 'network'`).
 * Returns false when the append threw, so a gate can say the record is missing; either way the call
 * stays refused, a lost row never turns into an allow.
 */
export function appendToolBlocked(
  audit: AuditSink,
  missionId: string,
  gate: 'grant' | 'acp' | 'network',
  tool: string,
  code: string,
  extra: { class?: string; target?: string } = {},
): boolean {
  try {
    audit.append({
      missionId,
      kind: 'tool_blocked',
      actor: `mission:${missionId}` as MissionActor,
      payload: {
        tool: clip(tool),
        class: extra.class ?? null,
        target: extra.target === undefined ? null : clip(extra.target),
        code,
        gate,
      },
    });
    return true;
  } catch {
    return false;
  }
}
