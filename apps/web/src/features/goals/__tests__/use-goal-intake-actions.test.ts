import { beforeEach, describe, expect, it, vi } from 'vitest';

// `configuredRun` is the only code that puts a creator spec and `verify: false` on the wire for a web create
// (useGoalCreate forwards its input to rpc.goals.create unchanged). Pinned here so neither is dropped silently.

const mutateAsync = vi.fn(async (_input: Record<string, unknown>) => ({ goal: { id: 'g1' } }));
const navigate = vi.fn();
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
vi.mock('../api/mutations', () => ({ useGoalCreate: () => ({ mutateAsync }) }));

import { type GoalConfiguredRun, useGoalIntakeActions } from '../useGoalIntakeActions';

const SPEC = {
  version: 1 as const,
  checks: [],
  rubric: [{ id: 'r', description: 'reads well', weight: 1, evidence: [] }],
  threshold: 0.8,
};
const config = (over: Partial<GoalConfiguredRun> = {}): GoalConfiguredRun => ({
  goalText: 'ship it',
  checks: [{ description: 'tests pass', command: 'pnpm test' }],
  rubric: [{ description: 'clear', weight: 1 }],
  boundaries: '',
  costLimit: 2,
  trials: 3,
  maxToolCallsPerTurn: 10,
  maxIdenticalToolCalls: 3,
  maxRecoveryAttempts: 2,
  allowDangerousToolCalls: false,
  ...over,
});

async function sent(c: GoalConfiguredRun): Promise<Record<string, unknown>> {
  // biome-ignore lint/correctness/useHookAtTopLevel: the hook calls only mocked, React-free hooks, so it runs as a plain function.
  await useGoalIntakeActions('p', () => {}).configuredRun(c);
  return mutateAsync.mock.calls.at(-1)?.[0] ?? {};
}

describe('useGoalIntakeActions.configuredRun', () => {
  beforeEach(() => {
    mutateAsync.mockClear();
    navigate.mockClear();
  });

  it('a creator spec is sent as verifierSpec with no acceptanceCriteria key', async () => {
    const input = await sent(config({ verifierSpec: SPEC }));
    expect(input.verifierSpec).toEqual(SPEC);
    expect(input).not.toHaveProperty('acceptanceCriteria');
    expect(navigate).toHaveBeenCalledWith('/goals/g1');
  });

  it('no spec still sends the acceptance criteria and no verifierSpec', async () => {
    const input = await sent(config());
    expect(input.acceptanceCriteria).toEqual({
      checks: [{ description: 'tests pass', command: 'pnpm test' }],
      rubric: [{ description: 'clear', weight: 1 }],
    });
    expect(input).not.toHaveProperty('verifierSpec');
    expect(input).not.toHaveProperty('verify');
  });

  it('Skip verification sends verify:false, and only then', async () => {
    expect((await sent(config({ verify: false }))).verify).toBe(false);
    expect(await sent(config())).not.toHaveProperty('verify');
  });
});
