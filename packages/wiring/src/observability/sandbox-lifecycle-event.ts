// The `sandbox.lifecycle` observability payload (plan 08 Task 0.13), built here
// so `EthosObservability.recordSandboxLifecycle` stays one line. METADATA ONLY:
// the workspace key is hashed (a key embeds a session or goal id) with
// `workspaceHash`, the same hash as the box's `ethos.workspace` tag, and the
// input type has no field that could carry an env value or command text.
// Pinned by `__tests__/sandbox-lifecycle-event.test.ts` (scanned with `detectSecrets`).

import { workspaceHash } from '@ethosagent/execution-sandbox';
import { workloadKindOf } from '@ethosagent/types';

export interface SandboxLifecycleInput {
  workspaceKey: string;
  /** `create`, `restore`, `hibernate`, `destroy`, `lost`, ... */
  kind: string;
  ok: boolean;
  provider?: string;
  /** Why (`idle`, `host-suspend`, `gone`); a short code, never free text from a box. */
  reason?: string;
  durationMs?: number;
}

export function sandboxLifecyclePayload(e: SandboxLifecycleInput): Record<string, unknown> {
  return {
    workspace: workspaceHash(e.workspaceKey),
    workload: workloadKindOf(e.workspaceKey),
    kind: e.kind,
    ok: e.ok,
    ...(e.provider !== undefined ? { provider: e.provider } : {}),
    ...(e.reason !== undefined ? { reason: e.reason.slice(0, 64) } : {}),
    ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
  };
}
