// GAPS-1: `goal_create` accepts `verifier_spec` (saved as an AGENT draft, never creator-approved) and
// `verify: false`. A spec goes through checkCreatorSpec (goal-verifier spec.ts) before anything is written.

import { canonicalJson, sha256Hex } from '@ethosagent/goal-verifier';
import type {
  GoalCheckDraft,
  GoalStore,
  GoalVerificationStore,
  Tool,
  ToolContext,
} from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { createGoalTools, type ProposeChecksDeps } from '../index';

const SPEC = {
  checks: [
    {
      id: 'unit',
      kind: 'command',
      description: 'echo prints ok',
      run: 'echo ok',
      stdout: { op: 'contains', value: 'ok' },
    },
  ],
  rubric: [] as unknown[],
};
const base = { title: 't', goal_text: 'do it' };
const ctx = { personalityId: 'eng', sessionKey: 'cli:x' } as unknown as ToolContext;

function setup(
  over: {
    verifies?: (p: string) => boolean;
    skipReason?: ProposeChecksDeps['skipReason'];
    saveDraftThrows?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const create = vi.fn((input: Record<string, unknown>) => {
    calls.push('create');
    return { id: 'g1', ...input };
  });
  const saveDraft = vi.fn((input: Omit<GoalCheckDraft, 'rev' | 'createdAt'>) => {
    calls.push('saveDraft');
    if (over.saveDraftThrows) throw new Error('disk full');
    return { ...input, rev: 1, createdAt: 1 } as GoalCheckDraft;
  });
  const onCreated = vi.fn(() => {
    calls.push('onCreated');
  });
  const deps: ProposeChecksDeps = {
    verification: { saveDraft } as unknown as ProposeChecksDeps['verification'] &
      GoalVerificationStore,
    goals: { get: () => null },
    mode: () => 'optional',
    configuredDrivers: new Set(),
    verifies: over.verifies ?? (() => true),
    ...(over.skipReason ? { skipReason: over.skipReason } : {}),
  };
  const make = (verifier?: ProposeChecksDeps) =>
    createGoalTools({ create } as unknown as GoalStore, onCreated, undefined, verifier).find(
      (t) => t.name === 'goal_create',
    ) as Tool<unknown>;
  return { create, saveDraft, onCreated, calls, deps, make };
}

describe('goal_create verifier_spec', () => {
  it('goal_create saves verifier_spec as an agent draft before onCreated', async () => {
    const { make, deps, create, saveDraft, calls } = setup();
    const res = await make(deps).execute({ ...base, verifier_spec: SPEC }, ctx);
    expect(res.ok).toBe(true);
    expect(calls).toEqual(['create', 'saveDraft', 'onCreated']);
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('verifierSpec');
    const saved = saveDraft.mock.calls[0]?.[0];
    expect(saved).toMatchObject({ goalId: 'g1', draftedBy: 'agent' });
    expect(saved?.draftSha256).toBe(sha256Hex(canonicalJson(saved?.spec)));
  });

  it('goal_create refuses verifier_spec when verification is off', async () => {
    const { make, create } = setup();
    const res = await make(undefined).execute({ ...base, verifier_spec: SPEC }, ctx);
    expect(res).toMatchObject({ ok: false, code: 'not_available' });
    expect(create).not.toHaveBeenCalled();
  });

  it('goal_create refuses verifier_spec for a personality the verifier skips', async () => {
    const { make, deps, create } = setup({ verifies: () => false });
    const res = await make(deps).execute({ ...base, verifier_spec: SPEC }, ctx);
    expect(res).toMatchObject({ ok: false, code: 'not_available' });
    expect(create).not.toHaveBeenCalled();
  });

  it('goal_create refuses verifier_spec with acceptance_spec', async () => {
    const { make, deps, create } = setup();
    const res = await make(deps).execute(
      { ...base, verifier_spec: SPEC, acceptance_spec: { checks: [], rubric: [] } },
      ctx,
    );
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(create).not.toHaveBeenCalled();
  });

  it('goal_create refuses verifier_spec with verify:false', async () => {
    const { make, deps, create } = setup();
    const res = await make(deps).execute({ ...base, verifier_spec: SPEC, verify: false }, ctx);
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(create).not.toHaveBeenCalled();
  });

  it('goal_create refuses verifier_spec on a goal the verifier would skip', async () => {
    const seen: unknown[] = [];
    const { make, deps, create, saveDraft } = setup({
      skipReason: (g) => {
        seen.push(g);
        return 'small';
      },
    });
    const res = await make(deps).execute(
      { ...base, verifier_spec: SPEC, max_attempts: 1, max_cost_usd: 0.1 },
      { ...ctx, origin: 'telegram:1' } as ToolContext,
    );
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(res.ok === false && res.error).toMatch(/small/);
    // The channel origin reaches the skip check (N1): a fixed origin would let a `skipOrigins` channel save a spec.
    expect(seen[0]).toMatchObject({ origin: 'telegram:1', maxAttempts: 1, maxCostUsd: 0.1 });
    expect(create).not.toHaveBeenCalled();
    expect(saveDraft).not.toHaveBeenCalled();
  });

  it('goal_create refuses an invalid verifier_spec and lists the issues', async () => {
    const { make, deps, create, saveDraft } = setup();
    const bad = { checks: [{ id: 'X', kind: 'nope' }], rubric: [] };
    const res = await make(deps).execute({ ...base, verifier_spec: bad }, ctx);
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(res.ok === false && res.error).toMatch(/checks\[0\]/);
    expect(create).not.toHaveBeenCalled();
    expect(saveDraft).not.toHaveBeenCalled();
  });

  it('goal_create lists at most 20 issues, one per line, then a "more" line (M9)', async () => {
    const { make, deps } = setup();
    // 20 checks (the most a spec may hold), two bad env names each: 40 issues.
    const bad = {
      checks: Array.from({ length: 20 }, (_, i) => ({
        id: `s${i}`,
        kind: 'command',
        description: 'd',
        run: 'true',
        env: { 'bad one': 'v', 'bad two': 'v' },
      })),
      rubric: [],
    };
    const res = await make(deps).execute({ ...base, verifier_spec: bad }, ctx);
    const text = res.ok === false ? res.error : '';
    const lines = text.split('\n').filter((l) => l.includes('checks['));
    expect(lines).toHaveLength(20);
    expect(text).toMatch(/\d+ more/);
  });

  it('a saveDraft failure returns execution_failed and starts nothing', async () => {
    const { make, deps, onCreated } = setup({ saveDraftThrows: true });
    const res = await make(deps).execute({ ...base, verifier_spec: SPEC }, ctx);
    expect(res).toMatchObject({ ok: false, code: 'execution_failed' });
    expect(onCreated).not.toHaveBeenCalled();
  });
});

describe('goal_create verify', () => {
  it('goal_create passes verify:false to the store', async () => {
    const { make, create } = setup();
    const res = await make(undefined).execute({ ...base, verify: false }, ctx);
    expect(res.ok).toBe(true);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ verify: false }));
  });

  it('goal_create refuses a non-boolean verify', async () => {
    const { make, create } = setup();
    const res = await make(undefined).execute({ ...base, verify: 'no' }, ctx);
    expect(res).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(create).not.toHaveBeenCalled();
  });
});
