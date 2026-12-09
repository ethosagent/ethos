import type { AgentLoop, PrivateChatSet } from '@ethosagent/core';
import type { GoalRunnerConfig } from '@ethosagent/goal-runner';
import { HOST_FS_TOOLS } from '@ethosagent/mission-runner';
import type { GoalOrigin, PersonalityConfig } from '@ethosagent/types';
import { goalRoomAudience, goalToolsetExclude } from './goal-audience';
import { isMissionOrigin } from './mission-act-wiring';

type RunAttempt = NonNullable<GoalRunnerConfig['runAttempt']>;
type RunPlan = NonNullable<GoalRunnerConfig['runPlan']>;

/** `RunOptions.readmitContainedExec` for a mission origin whose binding proved the exec runs in the box. */
const readmitFor = (o: {
  origin?: GoalOrigin;
  containedExec?: true;
}): { readmitContainedExec: 'mission-goal' } | Record<string, never> =>
  o.containedExec === true && isMissionOrigin(o.origin)
    ? { readmitContainedExec: 'mission-goal' as const }
    : {};

const HOST_FS_NAMES: ReadonlySet<string> = new Set(HOST_FS_TOOLS);

/** The channel exclusion for an origin; a mission goal also never lists the host file tools. */
const excludeFor = (origin: GoalOrigin | undefined): string[] | undefined => {
  const channelExclude = goalToolsetExclude(origin);
  return isMissionOrigin(origin)
    ? [...new Set([...(channelExclude ?? []), ...HOST_FS_TOOLS])]
    : channelExclude;
};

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
    const toolsetExclude = excludeFor(o.origin);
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
      // Nor host-cwd AGENTS.md / CLAUDE.md: its repo is the box (`mission-no-host-context.test.ts`).
      ...(isMissionOrigin(o.origin) ? { skipMemoryPrefetch: true, skipProjectContext: true } : {}),
      // ADR 0015: forwarded only for a mission origin whose binding proved the exec is in the box;
      // core re-checks the rest (`admitsMissionContainedExec`).
      ...readmitFor(o),
      ...(toolsetOverride ? { toolsetOverride } : {}),
      ...(toolsetExclude ? { toolsetExclude } : {}),
    });
  };
}

/**
 * `GoalRunnerConfig.runPlan` for the native loop: a read-only planning turn (`planToolset`, the
 * personality's read-only tools). A mission goal's plan turn also loses the host file tools (the grant
 * gate refuses them `host_fs`, so offering them only wastes turns) and, when the binding proved its
 * exec runs in the box (`containedExec`, set by `MissionActBinding.wrapPlan`), gets `terminal` back
 * (ADR 0015, `readmitFor`) to read `/workspace/repo`. `terminal` is added only if the personality
 * lists it. A limitation: a boxed `terminal` can also write in the box; the plan turn is read-only
 * by instruction, not by the toolset.
 */
export function createGoalPlan(deps: {
  loop: Pick<AgentLoop, 'run'>;
  personalities: { get(id: string): PersonalityConfig | undefined };
  privateChats: PrivateChatSet;
  planToolset: (personalityToolset: readonly string[] | undefined) => string[];
}): RunPlan {
  return (sessionKey, firstMessage, o) => {
    const ptoolset = o.personalityId ? deps.personalities.get(o.personalityId)?.toolset : undefined;
    const mission = isMissionOrigin(o.origin);
    const readmit = readmitFor(o);
    let toolsetOverride = deps.planToolset(ptoolset);
    if (mission) {
      toolsetOverride = toolsetOverride.filter((t) => !HOST_FS_NAMES.has(t));
      if ('readmitContainedExec' in readmit && ptoolset?.includes('terminal')) {
        toolsetOverride.push('terminal');
      }
    }
    const toolsetExclude = excludeFor(o.origin);
    return deps.loop.run(firstMessage, {
      sessionKey,
      // Same derivation as `createGoalAttempt`; a shared planning turn also loses
      // `memory_read`/`session_list_by_date` from its read-only set.
      roomAudience: goalRoomAudience(o.origin ?? '', deps.privateChats),
      initiator: 'system',
      abortSignal: o.abortSignal,
      ...(o.personalityId ? { personalityId: o.personalityId } : {}),
      ...(o.userId ? { userId: o.userId } : {}),
      // MSN-002: a mission goal turn never reads personality memory (also a `readmitFor` proof).
      ...(mission ? { skipMemoryPrefetch: true, skipProjectContext: true } : {}),
      ...readmit,
      toolsetOverride,
      ...(toolsetExclude ? { toolsetExclude } : {}),
    });
  };
}
