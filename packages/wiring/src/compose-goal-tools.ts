// Registers the agent-facing `goal_*` tools (split out of compose-tools.ts for its size budget).
//
// The store and runner behind them exist for ANY personality (web-created goals execute regardless); only these
// TOOLS are gated by the personality's toolset. `goal_propose_checks` is how a planning turn drafts checks
// (verifier-first goals): registered whenever `goals.verifier.mode` is not off, for ANY personality (the plan turn
// allowlists it itself, goal-verification-loop.ts `planToolset`), and never under the kill switch. The mode and the
// SQL drivers come from the same `resolveGoalVerifier` read as the runner's `verifierMode`. Pinned on the REAL
// registry by __tests__/goal-verification-wiring.test.ts "goal_propose_checks is on the REAL tool registry ...".

import { resolveGoalVerifier } from '@ethosagent/config';
import { type DefaultToolRegistry, privateChatSetFrom } from '@ethosagent/core';
import type { GoalRunner } from '@ethosagent/goal-runner';
import type { SQLiteGoalStore } from '@ethosagent/goal-store';
import { createGoalTools } from '@ethosagent/tools-goals';
import { goalRoomAudience } from './goal-audience';
import type { WiringConfig } from './index';

export function registerGoalTools(i: {
  tools: DefaultToolRegistry;
  goalStore: SQLiteGoalStore;
  runnerRef: { runner?: GoalRunner };
  config: WiringConfig;
  toolset: readonly string[] | undefined;
}): void {
  const verifier = resolveGoalVerifier(i.config);
  const hasGoalToolset = (i.toolset ?? []).some((name) => name.startsWith('goal_'));
  if (!hasGoalToolset && verifier.mode === 'off') return;
  // goal_create refuses a shared turn's goal unless its origin derives shared here, the same derivation the
  // runner uses (build-agent-loop.ts).
  const privateChats = privateChatSetFrom(i.config.privateChats);
  const proposeChecks =
    verifier.mode === 'off'
      ? undefined
      : {
          verification: i.goalStore,
          goals: i.goalStore,
          mode: () => verifier.mode,
          configuredDrivers: new Set(Object.keys(verifier.images.byDriver)),
          // The same membership test as GoalVerification.verifies and the verifier's needsApproval, from the
          // same resolveGoalVerifier read (mode is not off in this branch).
          verifies: (personalityId: string) =>
            verifier.personalities === 'all' || verifier.personalities.has(personalityId),
        };
  for (const tool of createGoalTools(
    i.goalStore,
    (id) => i.runnerRef.runner?.startGoal(id),
    (origin) => goalRoomAudience(origin, privateChats),
    proposeChecks,
  )) {
    if (hasGoalToolset || tool.name === 'goal_propose_checks') i.tools.register(tool);
  }
}
