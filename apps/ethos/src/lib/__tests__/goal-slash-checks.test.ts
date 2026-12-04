import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { ExecutableCheck, GoalCheckLock, VerifierSpec } from '@ethosagent/types';
import { canonicalJson, ReviewServiceError, sha256Hex } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LoopGoals, runGoalSlash } from '../goal-slash';

const c = { reset: '', dim: '', green: '', red: '', yellow: '' };
const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const spec: VerifierSpec = { version: 1, checks: [STRONG], rubric: [], threshold: 0.8 };

describe('/goal --quick, checks and approve', () => {
  let store: SQLiteGoalStore;
  let printed: string;
  const out = (s: string) => {
    printed += s;
  };
  const executor = () => ({
    canExecute: () => true,
    startGoal: vi.fn(async () => {}),
    steer: () => true,
    cancel: () => true,
    resume: async () => true,
  });

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    printed = '';
  });
  afterEach(() => store.close());

  it('--quick creates the goal with verify:false', async () => {
    const goals: LoopGoals = { store, executor: executor() };
    await runGoalSlash('--quick add a readme', { goals, personalityId: 'p', out, c });
    const [g] = store.list({ limit: 5 });
    expect(g?.goalText).toBe('add a readme');
    expect(g?.verify).toBe(false);
  });

  it('a plain /goal leaves verify unset', async () => {
    const goals: LoopGoals = { store, executor: executor() };
    await runGoalSlash('add a readme', { goals, personalityId: 'p', out, c });
    expect(store.list({ limit: 5 })[0]?.verify ?? null).toBeNull();
  });

  it('checks prints the drafted checks', async () => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    store.saveDraft({
      goalId: goal.id,
      spec,
      draftSha256: sha256Hex(canonicalJson(spec)),
      draftedBy: 'agent',
      notes: null,
    });
    const goals: LoopGoals = { store, executor: executor(), verification: store };
    await runGoalSlash(`checks ${goal.id}`, { goals, personalityId: 'p', out, c });
    expect(printed).toContain('pnpm build');
    expect(printed).toContain('strong');
    expect(printed).toContain('/goal approve');
  });

  it('approve binds to the sha8 and reports a refusal in words', async () => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    const d = store.saveDraft({
      goalId: goal.id,
      spec,
      draftSha256: sha256Hex(canonicalJson(spec)),
      draftedBy: 'agent',
      notes: null,
    });
    const approveDraft = vi.fn(
      async () => ({ payloadSha256: 'f'.repeat(64), tier: 'T0' }) as unknown as GoalCheckLock,
    );
    const goals: LoopGoals = {
      store,
      executor: executor(),
      verification: store,
      review: { approveDraft, rejectDraft: vi.fn() },
    };
    await runGoalSlash(`approve ${goal.id} ${d.draftSha256.slice(0, 8)}`, {
      goals,
      personalityId: 'p',
      out,
      c,
    });
    expect(approveDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        goalId: goal.id,
        rev: 1,
        draftSha256: d.draftSha256,
        via: 'cli',
        acknowledgeWeak: false,
      }),
    );
    expect(printed).toContain('Locked');

    printed = '';
    approveDraft.mockRejectedValueOnce(new ReviewServiceError('weak_spec', 'no strong check'));
    await runGoalSlash(`approve ${goal.id} ${d.draftSha256.slice(0, 8)}`, {
      goals,
      personalityId: 'p',
      out,
      c,
    });
    expect(printed).toContain('no strong check');
    expect(printed).toContain('ethos goals approve');

    printed = '';
    await runGoalSlash(`approve ${goal.id} deadbeef`, { goals, personalityId: 'p', out, c });
    expect(printed).toContain('changed');
  });

  it('approve says so when approval is not available in this session', async () => {
    const goals: LoopGoals = { store, executor: executor() };
    await runGoalSlash('approve g1 abcd1234', { goals, personalityId: 'p', out, c });
    expect(printed).toContain('not available');
  });
});
