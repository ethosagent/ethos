import { runIsTainted } from '@ethosagent/core';
import type { ToolResult } from '@ethosagent/types';

/**
 * The taint guard every IRREVERSIBLE mission tool calls first in `execute`: a turn that has read
 * untrusted content cannot take an irreversible action, in any mode (plan D-taint,
 * plan/phases/missions.md "Taint"). Returns the refusal to hand back, or `null` when the run is clean.
 *
 * Guarantees and their enforcers:
 * - "A tainted run is refused `tainted_context`": reads `runIsTainted` (packages/core/src/scoped/
 *   run-taint.ts), the live taint of the tool call this code runs inside; pinned by
 *   `__tests__/mission-taint.test.ts`, "an irreversible tool in a tainted run is refused".
 * - "A reversible tool is not refused": `pr_open` (pr.ts) does not call this; pinned by
 *   "pr_open in a tainted run is allowed".
 * Limitation: no real irreversible tool exists yet (pr_merge, deploy come later); until each one
 * calls this and a test pins it, nothing enforces the guard on it.
 */
export function refuseIfTainted(tainted: () => boolean = runIsTainted): ToolResult | null {
  return tainted() ? { ok: false, code: 'not_available', error: 'tainted_context' } : null;
}
