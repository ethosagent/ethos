import { MetricsGoalStore } from '@ethosagent/goal-store/metrics';
import { canonicalJson, ReviewServiceError, sha256Hex } from '@ethosagent/goal-verifier';
import { describe, expect, it } from 'vitest';
import { createGoalHistory } from '../goal-history';
import {
  blobPath,
  dataDir,
  mkGoal,
  SPEC,
  storage,
  store,
  useGoalVerificationFixtures,
} from './goal-verification-fixtures';

// P29: with `goals.verifier.mode: off` (no verifier composed) past goals keep their evidence and a person
// can still say a completed goal was not done.
useGoalVerificationFixtures();

const history = () => createGoalHistory({ dataDir, storage, goalStore: store });

describe('createGoalHistory', () => {
  it('reads evidence written under goals/evidence, as the operator', async () => {
    const h = history();
    const g = mkGoal();
    const row = await h.evidence.put({
      goalId: g.id,
      attemptN: 1,
      criterionId: 'c1',
      kind: 'check_stdout',
      producer: 'runner',
      mime: 'text/plain',
      text: 'old verdict bytes',
    });
    expect(await storage.exists(blobPath(row.contentSha256))).toBe(true);
    expect(await h.evidence.read(row, { operator: true })).toEqual({ text: 'old verdict bytes' });
    expect(h.verification.listEvidence(g.id).map((r) => r.id)).toEqual([row.id]);
  });

  it('records a reopen of a completed goal, once', () => {
    const h = history();
    const g = mkGoal();
    store.updateStatus(g.id, 'completed');
    h.review.reopen({ goalId: g.id, reason: 'not done', actor: 'web', via: 'web' });
    expect(store.listReviews(g.id).map((r) => r.kind)).toEqual(['reopen']);
    expect(() => h.review.reopen({ goalId: g.id, reason: 'again', actor: 'web' })).toThrow(
      ReviewServiceError,
    );
  });

  it('refuses every decision: nothing is locked, nothing changes status', async () => {
    const h = history();
    const g = mkGoal();
    store.updateStatus(g.id, 'awaiting_approval');
    const draft = store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: sha256Hex(canonicalJson(SPEC)),
      draftedBy: 'agent',
      notes: null,
    });
    await expect(
      h.review.approveDraft({
        goalId: g.id,
        rev: draft.rev,
        draftSha256: draft.draftSha256,
        actor: 'web',
        via: 'web',
        operator: true,
        acknowledgeWeak: true,
      }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(
      h.review.decideReview({ goalId: g.id, kind: 'accept', note: '', actor: 'web', via: 'web' }),
    ).rejects.toBeInstanceOf(ReviewServiceError);
    // F1: "run unverified" only RECORDS a decision (the host sweep resumes it), so the runner stubs cannot
    // refuse it: the face itself must, or a history-only host records a decision it can never act on.
    for (const runUnverified of [true, false]) {
      await expect(
        h.review.rejectDraft({
          goalId: g.id,
          reason: 'no',
          runUnverified,
          actor: 'web',
          via: 'web',
        }),
      ).rejects.toMatchObject({ code: 'unavailable' });
    }
    expect(store.listReviews(g.id)).toEqual([]);
    expect(store.getLock(g.id)).toBeNull();
    expect(store.get(g.id)?.status).toBe('awaiting_approval');
  });

  // I1: the production store (MetricsGoalStore) has `recordRetry`, so a `needs_review` goal with no lock could
  // otherwise queue a retry (and accept/reject answered a misleading bad_state). The face refuses all of them (run-unverified is pinned above).
  it.each([{ kind: 'retry' }, { kind: 'accept' }, { kind: 'reject' }] as const)(
    'refuses a $kind decision on a needs_review goal and records nothing',
    async ({ kind }) => {
      const real = new MetricsGoalStore(':memory:');
      try {
        const h = createGoalHistory({ dataDir, storage, goalStore: real });
        const g = real.create({
          userId: 'u',
          personalityId: 'p',
          origin: 'cli',
          title: 't',
          goalText: 'x',
        });
        real.updateStatus(g.id, 'needs_review');
        await expect(
          h.review.decideReview({ goalId: g.id, kind, note: 'n', actor: 'web', via: 'web' }),
        ).rejects.toMatchObject({ code: 'unavailable' });
        expect(real.listReviews(g.id)).toEqual([]);
        expect(real.getEvents(g.id).filter((e) => e.eventType === 'review_decided')).toEqual([]);
        expect(real.get(g.id)?.status).toBe('needs_review');
      } finally {
        real.close();
      }
    },
  );

  // P29 (goal-history.ts `terminalGoalIds`): prune under mode off reaches only terminal goals.
  it('prune purges a completed goal and leaves a running goal alone', async () => {
    const h = history();
    const done = mkGoal('done');
    const live = mkGoal('live');
    const put = (goalId: string, text: string) =>
      h.evidence.put({
        goalId,
        attemptN: 1,
        criterionId: 'c1',
        kind: 'check_stdout',
        producer: 'runner',
        mime: 'text/plain',
        text,
      });
    const doneRow = await put(done.id, 'bytes of the completed goal');
    const liveRow = await put(live.id, 'bytes of the running goal');
    store.updateStatus(done.id, 'completed');
    store.updateStatus(live.id, 'running');

    const r = await h.evidence.prune({ olderThanMs: -1 });

    expect(r).toMatchObject({ goals: 1, purged: 1 });
    expect(store.listEvidence(done.id).find((e) => e.id === doneRow.id)?.purgedAt).not.toBeNull();
    expect(store.listEvidence(live.id).find((e) => e.id === liveRow.id)?.purgedAt).toBeNull();
  });
});
