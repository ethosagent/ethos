import type { GoalRunner } from '@ethosagent/goal-runner';
import type { MetricsGoalStore } from '@ethosagent/goal-store/metrics';
import type { GoalStore } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { ComposeToolsResult } from '../compose-tools';
import type { CreateAgentLoopResult } from '../index';

// Regression: web-created goals never executed for a personality whose toolset
// lacked goal_* tools, because compose-tools only built the shared goalStore
// when the personality exposed goal_* tools. No store → build-agent-loop never
// built the loop-bearing GoalRunner → GoalsService fell back to a loop-less
// runner → web goals sat in `running` forever.
//
// The fix makes the goalStore (and therefore the loop-bearing runner) shared
// infrastructure that exists for ANY personality; only the agent-facing goal_*
// tool *registration* stays gated by the toolset. These type-level assertions
// lock that invariant at the contract surface: if either field is loosened back
// to optional (the shape that allowed the toolset gate to skip construction),
// this test stops compiling.

/** Compile-time assertion that `T` is exactly `Expected` (no `| undefined`). */
type Exact<T, Expected> = [T] extends [Expected] ? ([Expected] extends [T] ? true : false) : false;

describe('goal store is always wired (toolset-independent)', () => {
  it('ComposeToolsResult.goalStore is required (not gated by toolset)', () => {
    const goalStoreIsRequired: Exact<ComposeToolsResult['goalStore'], MetricsGoalStore> = true;
    expect(goalStoreIsRequired).toBe(true);
  });

  // F05 — the store and the loop-bearing runner leave wiring as ONE pair, so a
  // host forwards both or neither; web-api's GoalsService no longer builds its
  // own store or a loop-less runner to fill a gap.
  it('CreateAgentLoopResult.goals is a required store + executor pair', () => {
    const goalsIsRequired: Exact<
      Pick<CreateAgentLoopResult['goals'], 'store' | 'executor'>,
      { store: GoalStore; executor: GoalRunner }
    > = true;
    expect(goalsIsRequired).toBe(true);
  });

  // Verifier-first goals (task D4): the review/verification fields are OPTIONAL, because a deployment with
  // `goals.verifier.mode: off` composes none, and a host must handle their absence (not assume them).
  it('the verifier-first fields of goals are optional, so mode off is representable', () => {
    type Goals = CreateAgentLoopResult['goals'];
    const optional: [undefined] extends [Goals['review']] ? true : false = true;
    const optionalVerification: [undefined] extends [Goals['verification']] ? true : false = true;
    const optionalDocker: [undefined] extends [Goals['dockerAvailable']] ? true : false = true;
    expect([optional, optionalVerification, optionalDocker]).toEqual([true, true, true]);
  });
});
