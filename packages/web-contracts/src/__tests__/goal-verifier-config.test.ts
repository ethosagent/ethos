import { describe, expect, it } from 'vitest';
import { contract } from '../router';
import {
  GOAL_VERIFIER_CONFIG_DEFAULTS,
  GoalEvidencePruneInputSchema,
  GoalEvidencePruneOutputSchema,
  GoalVerifierConfigPatchSchema,
  GoalVerifierConfigSchema,
  GoalVerifierStatusSchema,
} from '../schemas';

// Verifier-first goals Task F4: `goals.verifier.*` through config.get / config.update, plus the
// read-only status and the evidence prune action.

const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('goals.verifier config patch', () => {
  it('accepts a digest-pinned image and refuses a floating tag', () => {
    expect(GoalVerifierConfigPatchSchema.safeParse({ image: `img@${DIGEST}` }).success).toBe(true);
    expect(GoalVerifierConfigPatchSchema.safeParse({ image: 'img:latest' }).success).toBe(false);
    expect(GoalVerifierConfigPatchSchema.safeParse({ images: { postgres: 'pg:16' } }).success).toBe(
      false,
    );
    expect(
      GoalVerifierConfigPatchSchema.safeParse({ images: { postgres: `pg@${DIGEST}`, mysql: null } })
        .success,
    ).toBe(true);
  });

  it('null clears a key; an unknown key is refused', () => {
    expect(GoalVerifierConfigPatchSchema.safeParse({ mode: null, memoryMb: null }).success).toBe(
      true,
    );
    expect(GoalVerifierConfigPatchSchema.safeParse({ bogus: 1 }).success).toBe(false);
  });

  it('bounds the numbers like the loader', () => {
    expect(GoalVerifierConfigPatchSchema.safeParse({ memoryMb: 64 }).success).toBe(false);
    expect(GoalVerifierConfigPatchSchema.safeParse({ maxVerifySec: 5 }).success).toBe(false);
    expect(GoalVerifierConfigPatchSchema.safeParse({ diskMb: 0 }).success).toBe(true);
    expect(GoalVerifierConfigPatchSchema.safeParse({ limits: { cpTimeoutSec: 0 } }).success).toBe(
      false,
    );
  });
});

describe('goals.verifier view, status and prune', () => {
  it('the view carries every key with the documented defaults', () => {
    const view = GoalVerifierConfigSchema.parse({
      ...GOAL_VERIFIER_CONFIG_DEFAULTS,
      personalities: [],
      image: '',
      images: {},
      judge: { models: [], sameFamily: 'review' },
      families: {},
      channelApprovers: {},
      limits: {},
    });
    expect(view.mode).toBe('off');
    expect(view.evidenceRetentionDays).toBe(180);
  });

  // M5: the loader splits on `,` and trims; the config writer (packages/config scalar.ts) also refuses a
  // control character. The wire refuses each field-level (`approverId`, schema/goal-verifier.ts) so the
  // form shows a field error rather than a generic write failure.
  it.each([
    ['U1', true],
    ['U 1', true],
    ['', false],
    [' U1', false],
    ['U1 ', false],
    ['U,1', false],
    ['U\n1', false],
    ['U\t1', false],
    ['U\r1', false],
    ['U\u00001', false],
    ['U\u007f1', false],
  ])('a channel approver id %j is accepted: %s', (id, ok) => {
    expect(
      GoalVerifierConfigPatchSchema.safeParse({ channelApprovers: { slack: [id] } }).success,
    ).toBe(ok);
  });

  it('prune: a whole number of days from 1 to 36500, dry run explicit', () => {
    expect(
      GoalEvidencePruneInputSchema.safeParse({ olderThanDays: 30, dryRun: true }).success,
    ).toBe(true);
    expect(GoalEvidencePruneInputSchema.safeParse({ olderThanDays: 0, dryRun: true }).success).toBe(
      false,
    );
    expect(GoalEvidencePruneInputSchema.safeParse({ olderThanDays: 30 }).success).toBe(false);
    expect(
      GoalEvidencePruneOutputSchema.parse({
        dryRun: true,
        goals: 2,
        olderThanDays: 30,
        purged: 3,
        keptShared: 1,
        blobsRemoved: 2,
        bytesFreed: 10,
      }).purged,
    ).toBe(3);
  });

  it('mounts goals.verifierStatus and goals.evidence.prune', () => {
    expect(contract.goals.verifierStatus).toBeDefined();
    expect(contract.goals.evidence.prune).toBeDefined();
    expect(
      GoalVerifierStatusSchema.parse({
        composed: false,
        mode: null,
        finishOnly: false,
        docker: null,
        diskCapNote: null,
        judge: { sameFamily: null, slots: [], warnings: [] },
      }).composed,
    ).toBe(false);
  });
});
