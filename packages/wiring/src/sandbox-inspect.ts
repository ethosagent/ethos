// Binds `sandbox_inspect`'s port (extensions/tools-sandbox, `SandboxInspectPort`)
// to the live `SandboxRuntime` (plan 08 Task 1.5.2). Who may read which key:
//
//   - Same deployment: the key must have a row in this deployment's
//     `sandboxes.db` (`SandboxRuntime.row`), on a provider registered in this
//     process (`SandboxRuntime.known`); otherwise it answers exactly as a
//     missing workspace.
//   - `goal:<id>`: the same predicate `goal_status` uses (`goalReadable`,
//     extensions/tools-goals): another personality's goal, or a private goal
//     read from a shared turn, is missing.
//   - `session:<k>`: only the caller's own (`rootSessionKey ?? sessionKey`).
//   - `job:` and `eval:` are refused (maintainer decision, plan 08 Task 1.5.2).
//
// The read itself is `createSandboxInspector` (execution-sandbox/src/inspect.ts):
// the read lease, the wake rule and the scrub with the bound secrets.
// Pinned by `__tests__/sandbox-inspect.test.ts`.

import { createSandboxInspector, SANDBOX_WORKSPACE_ROOT } from '@ethosagent/execution-sandbox';
import { type GoalOriginAudience, goalReadable } from '@ethosagent/tools-goals';
import type { SandboxInspectPort } from '@ethosagent/tools-sandbox';
import type { GoalStore, SecretsResolver, ToolContext } from '@ethosagent/types';
import { workloadKindOf } from '@ethosagent/types';
import type { SandboxRuntime } from './compose-sandbox';
import { locateWorkspace, refusedKind } from './sandbox-admin';

export interface SandboxInspectPortInput {
  runtime: Pick<SandboxRuntime, 'row' | 'known' | 'managerFor' | 'boundEnv' | 'seedDir' | 'policy'>;
  goals: Pick<GoalStore, 'get'>;
  /** The goal-origin audience `goal_status` reads (`goalRoomAudience`, goal-audience.ts). */
  originAudience?: GoalOriginAudience;
  secrets: SecretsResolver;
}

/** True when the calling turn may see `key` at all (before any ledger read; job:/eval: refused first). */
function visible(key: string, ctx: ToolContext, input: SandboxInspectPortInput): boolean {
  const kind = workloadKindOf(key);
  if (kind === 'chat') return key === `session:${ctx.rootSessionKey ?? ctx.sessionKey}`;
  if (kind !== 'goals') return false;
  const goal = input.goals.get(key.slice('goal:'.length));
  if (!goal) return false;
  const shared = ctx.roomAudience === 'shared';
  return goalReadable(goal, ctx.personalityId ?? 'default', shared, input.originAudience);
}

export function createSandboxInspectPort(input: SandboxInspectPortInput): SandboxInspectPort {
  const inspector = createSandboxInspector({ env: input.runtime.boundEnv, secrets: input.secrets });
  return {
    workspaceRoot: SANDBOX_WORKSPACE_ROOT,
    defaultGitDir: input.runtime.seedDir ?? SANDBOX_WORKSPACE_ROOT,
    bufferLines: () => input.runtime.policy.get().activityBufferLines,
    async inspect(key, plan, { wake }, ctx) {
      const refusal = refusedKind(key);
      if (refusal) return refusal;
      if (!visible(key, ctx, input)) return { status: 'not-found' };
      // An unregistered provider's row answers exactly as a missing workspace.
      const found = await locateWorkspace(input.runtime, key);
      if (!found.ok || found.row.state === 'destroyed') return { status: 'not-found' };
      return inspector.inspect(found.manager, key, plan, { wake });
    },
  };
}
