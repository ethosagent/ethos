import { GoalReviewWebService } from '@ethosagent/web-api';
import { describe, expect, it, vi } from 'vitest';
import { goalReviewWebFor } from '../goal-review-web';

// Why this test exists: `createWebApi({ goalReview })` was never given one, so every `goals.checks.*` RPC
// answered NOT_CONFIGURED. The host now builds the web face from what wiring composed on the loop
// (`result.goals`), and builds nothing of its own when the verifier is off.

const goal = { id: 'g1', status: 'awaiting_approval' };
const draft = {
  goalId: 'g1',
  rev: 2,
  draftSha256: 'x'.repeat(64),
  draftedBy: 'agent',
  spec: {
    version: 1,
    checks: [
      {
        id: 'c1',
        kind: 'command',
        description: 'build prints ok',
        run: 'pnpm build',
        stdout: { op: 'contains', value: 'ok' },
      },
    ],
    rubric: [],
    threshold: 0.8,
  },
};

describe('goalReviewWebFor', () => {
  it('is undefined when wiring composed no verification (mode off): the RPCs keep answering NOT_CONFIGURED', () => {
    expect(goalReviewWebFor({ store: { get: () => null }, executor: {} } as never)).toBeUndefined();
  });

  it('builds a GoalReviewWebService over the composed review service, store and docker probe', async () => {
    const approveDraft = vi.fn(async () => ({ payload: {}, tier: 'T0' }));
    const saveDraft = vi.fn();
    const web = goalReviewWebFor({
      store: { get: (id: string) => (id === 'g1' ? goal : null) },
      executor: {},
      verification: { latestDraft: () => draft, getLock: () => null, saveDraft },
      review: { approveDraft, rejectDraft: vi.fn() },
      dockerAvailable: async () => false,
      composed: { configuredDrivers: () => new Set(['postgres']) },
    } as never);
    expect(web).toBeInstanceOf(GoalReviewWebService);
    // The docker probe reaches the card's warnings, the review service reaches approve.
    const view = await web?.get('g1');
    expect(view?.warnings).toContain('docker_unavailable');
    await web?.approve({ id: 'g1', rev: 2, draftSha256: 'x'.repeat(64) });
    expect(approveDraft).toHaveBeenCalledWith(
      expect.objectContaining({ goalId: 'g1', via: 'web', operator: true }),
    );
  });
});
