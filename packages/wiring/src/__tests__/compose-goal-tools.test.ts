import { resolveGoalVerifier } from '@ethosagent/config';
import { DefaultToolRegistry } from '@ethosagent/core';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { describe, expect, it } from 'vitest';
import { goalCreateVerifier, registerGoalTools } from '../compose-goal-tools';
import type { WiringConfig } from '../index';

// Which `goal_*` tools `registerGoalTools` puts on the registry (D4 rereview1 N13b/N13c). Called directly:
// the tools are gated by the personality's toolset, `goal_propose_checks` by the verifier mode.

const IMG = `img@sha256:${'b'.repeat(64)}`;
const config = (mode?: 'off' | 'optional'): WiringConfig =>
  ({
    provider: 'anthropic',
    model: 'm',
    apiKey: 'k',
    ...(mode ? { goals: { verifier: { mode, image: IMG } } } : {}),
  }) as WiringConfig;

function names(toolset: readonly string[] | undefined, cfg: WiringConfig): string[] {
  const tools = new DefaultToolRegistry();
  registerGoalTools({
    tools,
    goalStore: new SQLiteGoalStore(':memory:'),
    runnerRef: {},
    config: cfg,
    toolset,
  });
  return ['goal_create', 'goal_propose_checks'].filter((n) => tools.get(n) !== undefined);
}

describe('registerGoalTools', () => {
  it('N13c: a personality with goal tools keeps goal_create when the verifier is off, without goal_propose_checks', () => {
    expect(names(['goal_create'], config('off'))).toEqual(['goal_create']);
    expect(names(['goal_create'], config())).toEqual(['goal_create']);
  });

  it('N13b: no goal toolset and the verifier off registers nothing', () => {
    expect(names(['read_file'], config('off'))).toEqual([]);
    expect(names(undefined, config())).toEqual([]);
  });

  it('with the verifier on, goal_propose_checks is registered for any personality; goal_create only for a goal toolset', () => {
    expect(names(['read_file'], config('optional'))).toEqual(['goal_propose_checks']);
    expect(names(['goal_create'], config('optional'))).toEqual([
      'goal_create',
      'goal_propose_checks',
    ]);
  });
});

// `goal_create`'s verifier face: the same predicates as GoalVerification (verifierApplies, creatorSkipReason),
// from the same resolveGoalVerifier read. Pinned here because the tool is built with it inside registerGoalTools.
describe('goalCreateVerifier', () => {
  const face = (verifier: object) =>
    goalCreateVerifier(
      resolveGoalVerifier({
        goals: { verifier: { mode: 'optional', image: IMG, ...verifier } },
      } as Parameters<typeof resolveGoalVerifier>[0]),
    );

  it('verifies is false for a personality outside the list and true inside it or under all', () => {
    const listed = face({ personalities: ['coder'] });
    expect(listed.verifies('coder')).toBe(true);
    expect(listed.verifies('other')).toBe(false);
    expect(face({}).verifies('anyone')).toBe(true);
  });

  it('skipReason reports the small and origin skip rules and nothing for an ordinary goal', () => {
    const f = face({ smallGoalUsd: 0.5, skipOrigins: ['cron'] });
    expect(f.skipReason({ origin: 'cli', maxAttempts: 3, maxCostUsd: 5 })).toBeNull();
    expect(f.skipReason({ origin: 'cli', maxAttempts: 1, maxCostUsd: 0.5 })).toBe('small');
    expect(f.skipReason({ origin: 'cron' })).toBe('origin');
  });
});
