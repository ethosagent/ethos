import { describe, expect, it, vi } from 'vitest';
import { reviewFace } from '../features/goals/wire-goals';
import { InMemoryGoalStore, recordingExecutor } from '../services/__tests__/in-memory-goals';

// `goals.evidence.prune` reaches the loop's ONE evidence store through `reviewFace`, in both shapes wiring
// hands out: the full composition (`composed.evidence`) and the verifier-off history (P29).

const COUNTS = { purged: 1, keptShared: 0, blobsRemoved: 1, bytesFreed: 5 };
const verification = {
  latestDraft: () => null,
  getLock: () => null,
  listEvidence: () => [],
  saveDraft: vi.fn() as never,
};
const review = {
  approveDraft: vi.fn(),
  rejectDraft: vi.fn(),
  decideReview: vi.fn(),
  markReviewStarted: vi.fn(),
  reopen: vi.fn(),
};

function store() {
  const s = new InMemoryGoalStore();
  const done = s.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'cli',
    title: 'a',
    goalText: 'x',
  });
  s.updateStatus(done.id, 'completed');
  const live = s.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'cli',
    title: 'b',
    goalText: 'x',
  });
  return { s, done, live };
}

describe('reviewFace prune', () => {
  it('composed: prunes the terminal goals through composed.evidence.prune', async () => {
    const { s, done } = store();
    const prune = vi.fn(async () => COUNTS);
    const web = reviewFace({
      store: s,
      executor: recordingExecutor({ canExecute: true }),
      verification,
      review,
      dockerAvailable: async () => true,
      composed: {
        configuredDrivers: () => new Set(),
        evidence: { read: vi.fn(), prune },
      },
    });
    const out = await web?.evidencePrune({ olderThanDays: 10, dryRun: true });
    expect(prune).toHaveBeenCalledWith({
      goalIds: [done.id],
      olderThanMs: 10 * 86_400_000,
      dryRun: true,
    });
    expect(out).toMatchObject({ goals: 1, ...COUNTS });
  });

  it('P29: with the verifier off, history.evidence.prune still prunes', async () => {
    const { s } = store();
    const prune = vi.fn(async () => COUNTS);
    const web = reviewFace({
      store: s,
      executor: recordingExecutor({ canExecute: true }),
      history: { verification, review, evidence: { read: vi.fn(), prune } },
    });
    await web?.evidencePrune({ olderThanDays: 1, dryRun: false });
    expect(prune).toHaveBeenCalledWith(expect.objectContaining({ dryRun: false }));
  });

  it('an evidence store without prune answers 503', async () => {
    const { s } = store();
    const web = reviewFace({
      store: s,
      executor: recordingExecutor({ canExecute: true }),
      history: { verification, review, evidence: { read: vi.fn() } },
    });
    await expect(web?.evidencePrune({ olderThanDays: 1, dryRun: true })).rejects.toMatchObject({
      status: 503,
    });
  });
});
