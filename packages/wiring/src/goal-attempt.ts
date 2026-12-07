import type { AgentLoop, PrivateChatSet } from '@ethosagent/core';
import type { GoalRunnerConfig } from '@ethosagent/goal-runner';
import { HOST_FS_TOOLS } from '@ethosagent/mission-runner';
import type { GoalOrigin, PersonalityConfig } from '@ethosagent/types';
import { goalRoomAudience, goalToolsetExclude } from './goal-audience';
import { isMissionOrigin } from './mission-act-wiring';

type RunAttempt = NonNullable<GoalRunnerConfig['runAttempt']>;

// Interactive tools that break goal autonomy: a fire-and-forget goal run has no user to answer
// them, so a call would hang the run forever. Stripped from the goal session's effective toolset.
// Extend this set as new interactive tools land.
const GOAL_EXCLUDED_TOOLS = new Set(['clarify']);

/**
 * `GoalRunnerConfig.runAttempt` for the native loop: one goal attempt is one `loop.run` with the
 * personality's toolset minus `GOAL_EXCLUDED_TOOLS`. `toolset` widens it for an origin (a mission
 * goal also gets `git_push` and `pr_open`, `MissionActBinding.toolset`).
 */
export function createGoalAttempt(deps: {
  loop: Pick<AgentLoop, 'run'>;
  personalities: { get(id: string): PersonalityConfig | undefined };
  privateChats: PrivateChatSet;
  toolset: (origin: GoalOrigin | undefined, base: string[] | undefined) => string[] | undefined;
}): RunAttempt {
  return (sessionKey, firstMessage, o) => {
    const ptoolset = o.personalityId ? deps.personalities.get(o.personalityId)?.toolset : undefined;
    const toolsetOverride = deps.toolset(
      o.origin,
      ptoolset?.filter((t) => !GOAL_EXCLUDED_TOOLS.has(t)),
    );
    // A mission goal never lists the host file tools (L3): `MissionActBinding.toolset` strips them
    // from a declared toolset, and this exclusion covers a personality that declares none (all tools).
    const channelExclude = goalToolsetExclude(o.origin);
    const toolsetExclude = isMissionOrigin(o.origin)
      ? [...new Set([...(channelExclude ?? []), ...HOST_FS_TOOLS])]
      : channelExclude;
    return deps.loop.run(firstMessage, {
      sessionKey,
      // Derived from the goal's origin on every attempt (`goalRoomAudience`):
      // a goal set in a group chat runs shared. Absent origin (a direct
      // `GoalRunner` caller) is judged as an unknown origin — shared.
      roomAudience: goalRoomAudience(o.origin ?? '', deps.privateChats),
      initiator: 'system',
      abortSignal: o.abortSignal,
      ...(o.steerSink ? { steerSink: o.steerSink } : {}),
      ...(o.personalityId ? { personalityId: o.personalityId } : {}),
      ...(o.userId ? { userId: o.userId } : {}),
      ...(o.maxToolCallsPerTurn != null ? { maxToolCallsPerTurn: o.maxToolCallsPerTurn } : {}),
      ...(o.maxIdenticalToolCalls != null
        ? { maxIdenticalToolCalls: o.maxIdenticalToolCalls }
        : {}),
      ...(o.allowDangerousToolCalls ? { allowDangerousToolCalls: true } : {}),
      // MSN-002: a mission's goal turn never reads personality memory (`goal-audience.test.ts`).
      ...(isMissionOrigin(o.origin) ? { skipMemoryPrefetch: true } : {}),
      // ADR 0015: forwarded only for a mission origin whose binding proved the exec is in the box;
      // core re-checks the rest (`admitsMissionContainedExec`). `runPlan` never sets it.
      ...(o.containedExec === true && isMissionOrigin(o.origin)
        ? { readmitContainedExec: 'mission-goal' as const }
        : {}),
      ...(toolsetOverride ? { toolsetOverride } : {}),
      ...(toolsetExclude ? { toolsetExclude } : {}),
    });
  };
}
