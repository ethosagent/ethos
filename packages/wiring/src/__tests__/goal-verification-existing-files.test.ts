import { canonicalJson, sha256Hex } from '@ethosagent/goal-verifier';
import type { ExecutableCheck, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { createGoalVerification } from '../goal-verification';
import {
  input,
  mkGoal,
  SPEC,
  STRONG,
  sandbox,
  store,
  useGoalVerificationFixtures,
} from './goal-verification-fixtures';

// `GoalVerification.existingFiles` answers the draft-time question of goal_propose_checks (which lockFiles exist
// now); the lock build stays strict and says how to recover. Setup: goal-verification-fixtures.ts.
useGoalVerificationFixtures();

type Read = { path: string; content: string } | { path: string; error: string };

const reading = (read: (paths: readonly string[]) => Read[]) => ({
  ...sandbox,
  readFiles: vi.fn(async (_ws: string, paths: readonly string[]) => read(paths)),
});

describe('GoalVerification.existingFiles', () => {
  it('returns the paths the workspace can read, and drops the ones reported missing', async () => {
    const v = await createGoalVerification(
      input({
        sandbox: reading((paths) =>
          paths.map((path) =>
            path === 'package-lock.json' ? { path, error: 'missing' } : { path, content: 'x' },
          ),
        ) as never,
      }),
    );
    if (!v) throw new Error('composed nothing');
    const found = await v.existingFiles(mkGoal(), ['src/a.test.ts', 'package-lock.json']);
    expect([...(found ?? [])]).toEqual(['src/a.test.ts']);
  });

  it('keeps a path whose read failed for another reason (it may exist)', async () => {
    const v = await createGoalVerification(
      input({
        sandbox: reading((paths) =>
          paths.map((path) => ({ path, error: 'output truncated' })),
        ) as never,
      }),
    );
    if (!v) throw new Error('composed nothing');
    expect([...((await v.existingFiles(mkGoal(), ['big.bin'])) ?? [])]).toEqual(['big.bin']);
  });

  it('is null when the sandbox cannot be used', async () => {
    const v = await createGoalVerification(
      input({
        sandbox: {
          ...sandbox,
          readFiles: async () => {
            throw new Error('docker is not reachable');
          },
        } as never,
      }),
    );
    if (!v) throw new Error('composed nothing');
    expect(await v.existingFiles(mkGoal(), ['a.txt'])).toBeNull();
  });
});

describe('lock build with a locked file the workspace lacks', () => {
  it('stays strict and tells the approver to reject the checks so the goal drafts them again', async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const spec: VerifierSpec = {
      ...SPEC,
      checks: [{ ...STRONG, kind: 'command', lockFiles: ['package-lock.json'] } as ExecutableCheck],
    };
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec,
      draftSha256: sha256Hex(canonicalJson(spec)),
      draftedBy: 'agent',
      notes: null,
    });
    store.updateStatus(g.id, 'awaiting_approval');
    const d = store.latestDraft(g.id);
    if (!d) throw new Error('no draft');
    await expect(
      v.review.approveDraft({
        goalId: g.id,
        rev: d.rev,
        draftSha256: d.draftSha256,
        actor: 'u',
        via: 'cli',
        operator: true,
        acknowledgeWeak: false,
      }),
    ).rejects.toMatchObject({
      code: 'lock_mismatch',
      message:
        'locked file package-lock.json does not exist in the workspace, so these checks cannot be locked; reject the checks so the goal drafts them again without it',
    });
  });
});
