import { describe, expect, it, vi } from 'vitest';
import { type EvidencePruner, GoalReviewWebService } from '../services/goal-review.service';

// `goals.evidence.prune`: the web counterpart of `ethos goals evidence prune`. Terminal goals only; the
// bytes and rows go through the one `EvidenceStore.prune` (injected here as `prune.run`).

const COUNTS = { goals: 4, purged: 3, keptShared: 1, blobsRemoved: 2, bytesFreed: 99 };

function setup(prune?: EvidencePruner) {
  return new GoalReviewWebService({
    store: {
      get: () => null,
      getAttempts: () => [],
      getEvents: () => [],
      listEvidence: () => [],
      latestDraft: () => null,
      getLock: () => null,
      saveDraft: vi.fn() as never,
    },
    review: {
      approveDraft: vi.fn(),
      rejectDraft: vi.fn(),
      decideReview: vi.fn(),
      markReviewStarted: vi.fn(),
      reopen: vi.fn(),
    },
    ...(prune ? { prune } : {}),
    dockerAvailable: async () => true,
    configuredDrivers: () => new Set(),
  });
}

describe('GoalReviewWebService.evidencePrune', () => {
  it('forwards only an age and a mode: terminal goals are selected inside the pruner lock', async () => {
    const run = vi.fn(async () => COUNTS);
    const out = await setup({ run }).evidencePrune({ olderThanDays: 30, dryRun: false });
    expect(run).toHaveBeenCalledWith({ olderThanMs: 30 * 86_400_000, dryRun: false });
    expect(out).toEqual({ dryRun: false, olderThanDays: 30, ...COUNTS });
  });

  it('a dry run is forwarded as a dry run', async () => {
    const run = vi.fn(async () => COUNTS);
    const out = await setup({ run }).evidencePrune({ olderThanDays: 7, dryRun: true });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
    expect(out.dryRun).toBe(true);
  });

  it('a server without an evidence store answers 503 and prunes nothing', async () => {
    await expect(setup().evidencePrune({ olderThanDays: 30, dryRun: true })).rejects.toMatchObject({
      status: 503,
    });
  });
});
