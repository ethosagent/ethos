// The goal runner's `GoalWorkspacePort` (extensions/goal-runner/src/workspace-port.ts)
// bound to the sandbox runtime (plan 07 D7, plan 08 Task 0.12). Every goal's
// commands share the workspace `goal:<id>` (`deriveWorkspaceKey`); this port
// tells that workspace's manager what the goal is doing:
//
//   - prefetch: record the run lease as the key's holder (the backend's
//     `holderFor`) and restore a hibernated box before the first command;
//   - parked: hibernate now;
//   - ended / interrupted: retention (`retentionFor`, execution-sandbox
//     src/retention.ts) sets `retain_until` from the LIVE `retainHours`
//     (`sandbox-policy.ts`) and destroys, hibernates or keeps the box;
//   - computeCostUsd: the workspace's compute spend, added to the goal's
//     LLM spend against `maxCostUsd` (plan 07 D14);
//   - activeSeconds: the workspace's active time, reported with it in the goal's
//     `usage` event (`GoalWorkspaceHooks.recordUsage`).
// A goal that never ran a sandboxed command has no row, and every call is a
// no-op. Every lifecycle call goes through the manager (plan 08 S4). Pinned by
// `__tests__/goal-workspace-port.test.ts`.

import { type GoalEndStatus, retentionFor } from '@ethosagent/execution-sandbox';
import type { GoalWorkspacePort } from '@ethosagent/goal-runner';
import type { SandboxRuntime } from './compose-sandbox';

const keyOf = (goalId: string) => `goal:${goalId}`;

export function createSandboxGoalPort(
  rt: SandboxRuntime,
  clock: () => number = Date.now,
): GoalWorkspacePort {
  async function owner(goalId: string) {
    const key = keyOf(goalId);
    const row = await rt.row(key);
    if (!row || row.state === 'destroyed') return undefined;
    return { key, row, manager: await rt.managerFor(row.provider) };
  }

  async function retain(goalId: string, status: GoalEndStatus): Promise<void> {
    rt.setHolder(keyOf(goalId), undefined);
    const o = await owner(goalId);
    if (!o) return;
    await rt.policy.refresh(); // a goal end reads the retainHours saved a moment ago, not a tick ago
    const at = clock();
    const d = retentionFor({ kind: 'goals', status, retainHours: rt.policy.get().retainHours, at });
    o.manager.setRetainUntil(o.key, d.destroyAt);
    if (d.action === 'destroy') await o.manager.destroy(o.key, `goal-${status}`);
    else if (d.action === 'hibernate') await o.manager.hibernate(o.key, `goal-${status}`);
    else o.manager.releaseHold(o.key); // kept running: the lander's exec must not hit the ended run's lease
  }

  return {
    async prefetch(goalId, lease) {
      rt.setHolder(keyOf(goalId), lease);
      const o = await owner(goalId);
      if (!o) return;
      // A resumed run takes over this process's own hold (the parked run's lease, or the process
      // holder an approval-time materialize used); a foreign live holder stays refused.
      o.manager.adopt(o.key, lease);
      if (o.row.state === 'hibernated') await o.manager.ensureRunning(o.key, lease);
    },
    async parked(goalId, reason) {
      rt.setHolder(keyOf(goalId), undefined); // the run is over: approval-time execs are not its lease
      const o = await owner(goalId);
      if (o) await o.manager.hibernate(o.key, `goal-${reason}`);
    },
    ended: (goalId, status) => retain(goalId, status),
    interrupted: (goalId) => retain(goalId, 'interrupted'),
    computeCostUsd(goalId) {
      const key = keyOf(goalId);
      const m = rt.managers().find((x) => x.row(key)?.provider === x.providerName);
      return m ? m.workspaceCostUsd(key) : 0;
    },
    activeSeconds(goalId) {
      const key = keyOf(goalId);
      const m = rt.managers().find((x) => x.row(key)?.provider === x.providerName);
      return m ? m.activeSeconds(key) : 0;
    },
  };
}
