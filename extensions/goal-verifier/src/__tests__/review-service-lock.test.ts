import { describe, expect, it, vi } from 'vitest';
import { canonicalJson, sha256Hex } from '../canonical';
import { ReviewServiceError } from '../review-service';
import {
  approve,
  goalWith,
  goodBuild,
  hashOf,
  resume,
  STRONG,
  service,
  setBuilt,
  setDuringBuild,
  spec,
  store,
  useReviewHarness,
  WEAK,
} from './review-service-fixtures';

describe('GoalReviewService', () => {
  useReviewHarness();

  describe('lock integrity', () => {
    it('refuses a built lock whose files differ from payload.lockedFiles', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      setBuilt((g, d) => ({
        ...goodBuild(g, d),
        files: [{ path: 'tests/a.test.ts', text: 'tampered' }],
      }));
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
      });
      setBuilt((g, d) => ({ ...goodBuild(g, d), files: [] }));
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
      });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.listEvidence(goal.id)).toEqual([]);
    });

    it('refuses a payload whose hash or spec does not match', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      setBuilt((g, d) => ({ ...goodBuild(g, d), sha256: '0'.repeat(64) }));
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
      });
      setBuilt((g, d) => goodBuild(g, { ...d, spec: spec(STRONG, WEAK) }));
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
      });
      expect(store.getLock(goal.id)).toBeNull();
    });

    it('N9d/N9e: refuses a built lock for another tier or another goal', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      setBuilt((g, d) => {
        const b = goodBuild(g, d);
        const payload = { ...b.payload, tier: 'T1' as const };
        return { ...b, payload, sha256: sha256Hex(canonicalJson(payload)) };
      });
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
        message: expect.stringContaining('tier'),
      });
      setBuilt((g, d) => {
        const b = goodBuild(g, d);
        const payload = { ...b.payload, goalId: 'other-goal' };
        return { ...b, payload, sha256: sha256Hex(canonicalJson(payload)) };
      });
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
        message: expect.stringContaining('another goal'),
      });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.listEvidence(goal.id)).toEqual([]);
    });

    it('a reject or newer draft that lands while the lock is built wins, and stores no bytes', async () => {
      const a = goalWith(spec(STRONG));
      setDuringBuild((g) => store.updateStatus(g.id, 'running'));
      await expect(service().approveDraft(approve(a.goal.id, a.draft))).rejects.toMatchObject({
        code: 'bad_state',
      });
      expect(store.getLock(a.goal.id)).toBeNull();
      expect(store.listEvidence(a.goal.id)).toEqual([]);

      const b = goalWith(spec(STRONG));
      const newer = spec(STRONG, WEAK);
      setDuringBuild((g) =>
        store.saveDraft({
          goalId: g.id,
          spec: newer,
          draftSha256: hashOf(newer),
          draftedBy: 'agent',
          notes: null,
        }),
      );
      await expect(service().approveDraft(approve(b.goal.id, b.draft))).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(store.getLock(b.goal.id)).toBeNull();
      expect(store.listEvidence(b.goal.id)).toEqual([]);
    });

    it('a cancel that lands after the re-check is caught inside the lock transaction', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      const real = store.lockChecksWithDecision.bind(store);
      vi.spyOn(store, 'lockChecksWithDecision').mockImplementation((lock, opts, r, payload) => {
        store.cancelAwaitingApproval(goal.id);
        return real(lock, opts, r, payload);
      });
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'bad_state',
      });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.get(goal.id)?.status).toBe('cancelled');
      expect(resume).not.toHaveBeenCalled();
    });

    it('two concurrent approvals: one locks, the other gets a conflict (card: ok false)', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      const svc = service();
      const results = await Promise.allSettled([
        svc.approveDraft(approve(goal.id, draft)),
        svc.approveDraft(approve(goal.id, draft)),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = results.find((r) => r.status === 'rejected');
      expect(lost?.status === 'rejected' && lost.reason).toBeInstanceOf(ReviewServiceError);
      expect(lost?.status === 'rejected' && lost.reason.code).toBe('conflict');
    });
  });

  it('approving again is idempotent: no second lock, no run started', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const svc = service();
    const first = await svc.approveDraft(approve(goal.id, draft));
    const again = await svc.approveDraft(approve(goal.id, draft));
    expect(again.payloadSha256).toBe(first.payloadSha256);
    expect(resume).not.toHaveBeenCalled();
    expect(store.listReviews(goal.id)).toHaveLength(1);
    expect(store.listEvidence(goal.id).filter((e) => e.kind === 'baseline')).toHaveLength(1);
  });

  describe('reopen', () => {
    it('records a false-done signal on a completed goal and leaves it completed', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      const out = service().reopen({ goalId: goal.id, reason: 'tests were not run', actor: 'U1' });

      expect(out.status).toBe('completed');
      expect(store.listReviews(goal.id)).toMatchObject([
        { kind: 'reopen', note: 'tests were not run', decidedBy: 'U1' },
      ]);
      const event = store.getEvents(goal.id).find((e) => e.eventType === 'review_decided');
      expect(event?.payload).toMatchObject({ kind: 'reopen', actor: 'U1' });
    });

    it('refuses any other status', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      expect(() => service().reopen({ goalId: goal.id, reason: 'x', actor: 'U1' })).toThrowError(
        expect.objectContaining({ code: 'bad_state' }),
      );
      expect(store.listReviews(goal.id)).toEqual([]);
    });

    it('N8b: refuses exhausted, failed and cancelled goals, recording nothing', () => {
      for (const status of ['exhausted', 'failed', 'cancelled'] as const) {
        const { goal } = goalWith(spec(STRONG), 'agent', 'running');
        store.updateStatus(goal.id, status);
        expect(() => service().reopen({ goalId: goal.id, reason: 'x', actor: 'U1' })).toThrowError(
          expect.objectContaining({ code: 'bad_state' }),
        );
        expect(store.listReviews(goal.id)).toEqual([]);
        expect(store.getEvents(goal.id).some((e) => e.eventType === 'review_decided')).toBe(false);
      }
    });

    it('P15: a second reopen is refused; one review_decided reopen event', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      const svc = service();
      svc.reopen({ goalId: goal.id, reason: 'first', actor: 'U1' });
      expect(() => svc.reopen({ goalId: goal.id, reason: 'second', actor: 'U2' })).toThrowError(
        expect.objectContaining({ code: 'bad_state' }),
      );
      expect(store.listReviews(goal.id).filter((r) => r.kind === 'reopen')).toHaveLength(1);
      const events = store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided');
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({ kind: 'reopen', actor: 'U1' });
    });

    it('P15: the store refuses a second reopen row (a racing process passes the service check)', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      const svc = service();
      const real = store.listReviews.bind(store);
      // Simulate the race: the service's pre-check sees no reopen row although another process wrote one.
      store.recordReview(goal.id, null, {
        kind: 'reopen',
        note: 'other',
        decidedBy: 'U9',
        via: 'cli',
      });
      vi.spyOn(store, 'listReviews').mockReturnValueOnce([]);
      expect(() => svc.reopen({ goalId: goal.id, reason: 'late', actor: 'U1' })).toThrowError(
        expect.objectContaining({ code: 'bad_state' }),
      );
      expect(real(goal.id).filter((r) => r.kind === 'reopen')).toHaveLength(1);
    });

    it('only the duplicate-reopen UNIQUE failure becomes bad_state; any other store error is rethrown', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      vi.spyOn(store, 'recordReview').mockImplementationOnce(() => {
        throw new Error('NOT NULL constraint failed: goal_reviews.note');
      });
      expect(() => service().reopen({ goalId: goal.id, reason: 'x', actor: 'U1' })).toThrowError(
        'NOT NULL constraint failed',
      );
    });
  });

  // m1: the approve path is one transaction: lock + approve_checks row + review_decided event.
  describe('atomic decisions', () => {
    const failEventsOf = (type: string) => {
      const real = store.appendEvent.bind(store);
      vi.spyOn(store, 'appendEvent').mockImplementation((id, t, p) => {
        if (t === type) throw new Error('disk full');
        real(id, t, p);
      });
    };

    it('m1: approving leaves no lock and no review row when the audit event cannot be written', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      failEventsOf('review_decided');
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toThrow('disk full');
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.listReviews(goal.id)).toEqual([]);
      expect(store.getEvents(goal.id).some((e) => e.eventType === 'checks_locked')).toBe(false);
    });

    it('m2: reopen leaves no review row when the event cannot be written', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      failEventsOf('review_decided');
      expect(() => service().reopen({ goalId: goal.id, reason: 'x', actor: 'U1' })).toThrow(
        'disk full',
      );
      expect(store.listReviews(goal.id)).toEqual([]);
    });

    it('m8: run-unverified records nothing when the goal was cancelled after the parked check', async () => {
      const { goal } = goalWith(spec(STRONG));
      // The cancel lands between `parked()` and the write (the lock check sits between them).
      vi.spyOn(store, 'getLock').mockImplementationOnce(() => {
        store.updateStatus(goal.id, 'cancelled');
        return null;
      });
      await expect(
        service().rejectDraft({
          goalId: goal.id,
          reason: 'run it',
          runUnverified: true,
          actor: 'U1',
          via: 'cli',
        }),
      ).rejects.toMatchObject({ code: 'bad_state' });
      expect(store.listReviews(goal.id)).toEqual([]);
      expect(store.getEvents(goal.id).some((e) => e.eventType === 'review_decided')).toBe(false);
    });

    it('m-A: a deny leaves the goal awaiting_approval and no row when the audit event cannot be written', async () => {
      const { goal } = goalWith(spec(STRONG));
      failEventsOf('review_decided');
      await expect(
        service().rejectDraft({
          goalId: goal.id,
          reason: 'no',
          runUnverified: false,
          actor: 'U1',
          via: 'web',
        }),
      ).rejects.toThrow('disk full');
      expect(store.get(goal.id)?.status).toBe('awaiting_approval');
      expect(store.listReviews(goal.id)).toEqual([]);
    });

    it('m-B: run-unverified records nothing when an approval locks the goal after the lock check', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      // The approval lands between the service's lock check and the write: the check saw no lock.
      vi.spyOn(store, 'getLock').mockImplementationOnce(() => {
        const b = goodBuild(goal, draft);
        store.lockChecks(
          {
            goalId: goal.id,
            payload: b.payload,
            payloadSha256: b.sha256,
            approvedBy: 'U1',
            approvedVia: 'cli',
            tier: 'T0',
          },
          {},
        );
        return null;
      });
      await expect(
        service().rejectDraft({
          goalId: goal.id,
          reason: 'run it',
          runUnverified: true,
          actor: 'U1',
          via: 'cli',
        }),
      ).rejects.toMatchObject({ code: 'bad_state' });
      expect(store.listReviews(goal.id)).toEqual([]);
      expect(store.getEvents(goal.id).some((e) => e.eventType === 'review_decided')).toBe(false);
    });
  });
});
