// Registers the agent-facing `goal_*` tools (split out of compose-tools.ts for its size budget).
//
// The store and runner behind them exist for ANY personality (web-created goals execute regardless); only these
// TOOLS are gated by the personality's toolset. `goal_propose_checks` is how a planning turn drafts checks
// (verifier-first goals): registered whenever `goals.verifier.mode` is not off, for ANY personality (the plan turn
// allowlists it itself, goal-verification-loop.ts `planToolset`), and never under the kill switch. The mode and the
// SQL drivers come from the same `resolveGoalVerifier` read as the runner's `verifierMode`. Pinned on the REAL
// registry by __tests__/goal-verification-wiring.test.ts "goal_propose_checks is on the REAL tool registry ...".

import { type GoalVerifierSettings, resolveGoalVerifier } from '@ethosagent/config';
import { type DefaultToolRegistry, privateChatSetFrom } from '@ethosagent/core';
import type { GoalRunner } from '@ethosagent/goal-runner';
import type { SQLiteGoalStore } from '@ethosagent/goal-store';
import { creatorFace } from '@ethosagent/goal-verifier';
import { createGoalTools, type ProposeChecksDeps } from '@ethosagent/tools-goals';
import { goalRoomAudience } from './goal-audience';
import type { WiringConfig } from './index';

/**
 * `goal_create`'s verifier face: the same `creatorFace` owner as
 * `GoalVerification` (goal-verification.ts), from the one `resolveGoalVerifier` read. Pinned by
 * __tests__/compose-goal-tools.test.ts "goalCreateVerifier".
 */
export function goalCreateVerifier(verifier: GoalVerifierSettings) {
  const face = creatorFace(verifier);
  return { verifies: face.verifies, skipReason: face.creatorSkipReason };
}

/** Late-binding ref for the loop-bearing GoalRunner, assigned in build-agent-loop. */
export interface GoalRunnerRef {
  runner?: GoalRunner;
  /** `GoalVerification.existingFiles`, bound once the loop's verifier is composed; absent, lockFiles are kept as drafted. */
  existingFiles?: ProposeChecksDeps['existingFiles'];
  /** `GoalVerification.judgeSlots.length > 0`, bound with `existingFiles`; absent, the rubric is kept as drafted. */
  judgeConfigured?: () => boolean;
}

export function registerGoalTools(i: {
  tools: DefaultToolRegistry;
  goalStore: SQLiteGoalStore;
  runnerRef: GoalRunnerRef;
  config: WiringConfig;
  toolset: readonly string[] | undefined;
}): void {
  const verifier = resolveGoalVerifier(i.config);
  const hasGoalToolset = (i.toolset ?? []).some((name) => name.startsWith('goal_'));
  if (!hasGoalToolset && verifier.mode === 'off') return;
  // goal_create refuses a shared turn's goal unless its origin derives shared here, the same derivation the
  // runner uses (build-agent-loop.ts).
  const privateChats = privateChatSetFrom(i.config.privateChats);
  const proposeChecks: ProposeChecksDeps | undefined =
    verifier.mode === 'off'
      ? undefined
      : {
          verification: i.goalStore,
          goals: i.goalStore,
          mode: () => verifier.mode,
          configuredDrivers: new Set(Object.keys(verifier.images.byDriver)),
          ...goalCreateVerifier(verifier),
          existingFiles: async (goal, paths) =>
            (await i.runnerRef.existingFiles?.(goal, paths)) ?? null,
          // Bound late like `existingFiles`; until then the panel is unknown and the rubric is kept.
          judgeConfigured: () => i.runnerRef.judgeConfigured?.() ?? true,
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
