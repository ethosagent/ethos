import { describe, expect, it } from 'vitest';
import { createGoalVerification } from '../goal-verification';
import {
  baseConfig,
  IMG,
  input,
  lock,
  mkGoal,
  SPEC,
  store,
  useGoalVerificationFixtures,
} from './goal-verification-fixtures';

useGoalVerificationFixtures();

// `GoalVerification.verifies` is the one "does the verifier apply to this personality" predicate the
// create surfaces (goal_create, web form, `ethos goals create`) ask before accepting a creator spec.
describe('GoalVerification.verifies', () => {
  it('verifies: false in mode off, under the kill switch, and for a personality outside the list; true otherwise', async () => {
    const all = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'optional', image: IMG } } }) }),
    );
    expect(all?.verifies('anyone')).toBe(true);

    const listed = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'required', image: IMG, personalities: ['coder'] } },
        }),
      }),
    );
    expect(listed?.verifies('coder')).toBe(true);
    expect(listed?.verifies('other')).toBe(false);

    // Kill switch: mode off with a locked live goal composes a finish-only verifier.
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: 'd'.repeat(64),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'running');
    lock(g.id, 'running');
    const finishOnly = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'off' } } }) }),
    );
    expect(finishOnly?.finishOnly).toBe(true);
    expect(finishOnly?.verifies('coder')).toBe(false);
  });
});

describe('GoalVerification.creatorSkipReason', () => {
  it('creatorSkipReason applies the verifier skip rules from the composed settings', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: {
            verifier: { mode: 'optional', image: IMG, smallGoalUsd: 0.5, skipOrigins: ['web'] },
          },
        }),
      }),
    );
    expect(v?.creatorSkipReason({ origin: 'cli', maxAttempts: 3, maxCostUsd: 5 })).toBeNull();
    expect(v?.creatorSkipReason({ origin: 'cli', maxAttempts: 1, maxCostUsd: 0.5 })).toBe('small');
    expect(v?.creatorSkipReason({ origin: 'web' })).toBe('origin');
  });
});
