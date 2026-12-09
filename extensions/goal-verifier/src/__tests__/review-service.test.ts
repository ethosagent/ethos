import type { ExecutableCheck, GoalCheckDraft, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../canonical';
import { evaluateApproval, goalChecksCardId, parseGoalCardId } from '../review-service';
import {
  approve,
  card,
  cas,
  draftOf,
  goalWith,
  hashOf,
  LOCKED_TEXT,
  reject,
  resume,
  STRONG,
  service,
  setDuringBuild,
  spec,
  store,
  T1_CHECK,
  T2_CHECK,
  useReviewHarness,
  WEAK,
} from './review-service-fixtures';

describe('evaluateApproval', () => {
  const draft = (s: VerifierSpec, by: GoalCheckDraft['draftedBy'] = 'agent') =>
    ({ spec: s, draftedBy: by }) as GoalCheckDraft;

  it('decides who may approve, from the draft alone', () => {
    expect(evaluateApproval(draft(spec(STRONG)), 'never')).toEqual({
      tier: 'T0',
      strong: true,
      needs: 'person',
    });
    expect(evaluateApproval(draft(spec(STRONG)), 't0').needs).toBe('auto');
    // auto_t0 is T0 and strong only.
    expect(evaluateApproval(draft(spec(T1_CHECK)), 't0')).toMatchObject({
      tier: 'T1',
      needs: 'person',
    });
    expect(evaluateApproval(draft(spec(WEAK)), 't0')).toMatchObject({
      strong: false,
      needs: 'person',
    });
    expect(evaluateApproval(draft(spec(STRONG, T2_CHECK)), 't0').needs).toBe('person');
    // creator drafts: T0 and T1 are approved by the author, T2 is not.
    expect(evaluateApproval(draft(spec(T1_CHECK), 'creator'), 'never').needs).toBe('creator');
    expect(evaluateApproval(draft(spec(T2_CHECK), 'creator'), 't0').needs).toBe('person');
  });
});

describe('parseGoalCardId', () => {
  const sha = 'a'.repeat(64);
  const id = goalChecksCardId('g-1', { rev: 3, draftSha256: sha } as GoalCheckDraft);

  it('reads back what goalChecksCardId wrote', () => {
    expect(parseGoalCardId(id)).toEqual({ goalId: 'g-1', rev: 3, sha12: 'a'.repeat(12) });
  });

  it.each([
    ['another prefix', 'tool:g-1:3:aaaaaaaaaaaa'],
    ['no parts', 'goal-checks:'],
    ['too few parts', 'goal-checks:g-1:3'],
    ['too many parts', 'goal-checks:g-1:3:aaaaaaaaaaaa:x'],
    ['empty goal id', 'goal-checks::3:aaaaaaaaaaaa'],
    ['a short hash', 'goal-checks:g-1:3:aaaa'],
    ['rev 0', 'goal-checks:g-1:0:aaaaaaaaaaaa'],
    ['a fractional rev', 'goal-checks:g-1:1.5:aaaaaaaaaaaa'],
    ['a non-numeric rev', 'goal-checks:g-1:x:aaaaaaaaaaaa'],
  ])('is null for %s', (_name, bad) => {
    expect(parseGoalCardId(bad)).toBeNull();
  });
});

describe('GoalReviewService', () => {
  useReviewHarness();

  it('approves the shown draft: lock, review row, audit event, raw locked bytes; starts no run (P28)', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const lock = await service().approveDraft(approve(goal.id, draft));
    const order = store.getEvents(goal.id).map((e) => e.eventType);

    expect(store.getLock(goal.id)?.payloadSha256).toBe(lock.payloadSha256);
    expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['approve_checks']);
    const baseline = store.listEvidence(goal.id).filter((e) => e.kind === 'baseline');
    expect(baseline).toHaveLength(1);
    // P12: the exact bytes the lock hashed, not a redacted copy.
    expect(baseline[0]?.contentSha256).toBe(sha256Hex(LOCKED_TEXT));
    expect(cas.blobs.get(baseline[0]?.contentSha256 ?? '')).toBe(LOCKED_TEXT);
    // D10: the audit event exists before the goal runs, for a human approval too.
    expect(order).toContain('checks_locked');
    expect(order).toContain('review_decided');
    // P28: only the decision is recorded; the goal stays parked until a host's sweep resumes it.
    expect(resume).not.toHaveBeenCalled();
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
  });

  it('rowVia: the review row says mission_yolo, the lock keeps its own via', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    await service().approveDraft({
      ...approve(goal.id, draft, { via: 'cli' as const }),
      rowVia: 'mission_yolo',
    });
    expect(store.getLock(goal.id)?.approvedVia).toBe('cli');
    expect(store.listReviews(goal.id).map((r) => r.via)).toEqual(['mission_yolo']);
  });

  it('R4 stale approval refused', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const newer = spec(STRONG, WEAK);
    store.saveDraft({
      goalId: goal.id,
      spec: newer,
      draftSha256: hashOf(newer),
      draftedBy: 'agent',
      notes: null,
    });

    await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(
      service().approveDraft(approve(goal.id, draftOf(goal.id), { draftSha256: '0'.repeat(64) })),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(store.getLock(goal.id)).toBeNull();
    expect(resume).not.toHaveBeenCalled();
  });

  it('M3: the same sha at an older rev is refused (conflict)', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    store.saveDraft({
      goalId: goal.id,
      spec: spec(STRONG),
      draftSha256: draft.draftSha256,
      draftedBy: 'agent',
      notes: null,
    });
    expect(draftOf(goal.id).rev).toBe(draft.rev + 1);
    await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(store.getLock(goal.id)).toBeNull();
    expect(resume).not.toHaveBeenCalled();
  });

  it('stale card refused: a rev 1 card after rev 2 was saved locks nothing', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const newer = spec(STRONG, WEAK);
    store.saveDraft({
      goalId: goal.id,
      spec: newer,
      draftSha256: hashOf(newer),
      draftedBy: 'agent',
      notes: null,
    });

    const res = await service().decideApproval(card(goal.id, draft));
    expect(res).toMatchObject({ ok: false });
    expect(store.getLock(goal.id)).toBeNull();
  });

  it('stale card refused on the rev alone: a re-saved identical spec is still a newer draft', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    store.saveDraft({
      goalId: goal.id,
      spec: draft.spec,
      draftSha256: draft.draftSha256,
      draftedBy: 'agent',
      notes: null,
    });

    expect(await service().decideApproval(card(goal.id, draft))).toMatchObject({ ok: false });
    expect(store.getLock(goal.id)).toBeNull();
  });

  it('a card id needs the full 12-char sha prefix', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const short = `goal-checks:${goal.id}:${draft.rev}:${draft.draftSha256.slice(0, 3)}`;
    expect(
      await service().decideApproval(card(goal.id, draft, { approvalId: short })),
    ).toMatchObject({ ok: false });
    expect(store.getLock(goal.id)).toBeNull();
  });

  it('R5 channel approver binding', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const svc = service();
    await expect(
      svc.approveDraft(approve(goal.id, draft, { via: 'channel', platform: 'slack', actor: 'U9' })),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      svc.approveDraft(
        approve(goal.id, draft, { via: 'channel', platform: 'discord', actor: 'U1' }),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(await svc.decideApproval(card(goal.id, draft, { decidedBy: 'U9' }))).toMatchObject({
      ok: false,
    });
    expect(store.getLock(goal.id)).toBeNull();

    expect(await svc.decideApproval(card(goal.id, draft))).toEqual({ ok: true });
    expect(store.getLock(goal.id)?.approvedVia).toBe('channel');
  });

  it('channel deny by a non-approver is refused and cancels nothing', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const svc = service();
    expect(
      await svc.decideApproval(card(goal.id, draft, { decision: 'deny', decidedBy: 'U9' })),
    ).toMatchObject({
      ok: false,
    });
    expect(reject).not.toHaveBeenCalled();
    expect(store.listReviews(goal.id)).toEqual([]);

    expect(await svc.decideApproval(card(goal.id, draft, { decision: 'deny' }))).toEqual({
      ok: true,
    });
    expect(reject).toHaveBeenCalledWith(goal.id, expect.objectContaining({ runUnverified: false }));
  });

  it('P18: a channel deny always cancels, whatever the note says', async () => {
    for (const note of ['run unverified', 'do NOT run unverified', '']) {
      reject.mockClear();
      const { goal, draft } = goalWith(spec(STRONG));
      const res = await service().decideApproval(card(goal.id, draft, { decision: 'deny', note }));
      expect(res).toEqual({ ok: true });
      expect(reject).toHaveBeenCalledWith(
        goal.id,
        expect.objectContaining({ runUnverified: false }),
      );
      expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['reject_checks']);
    }
  });

  it('a channel deny with an empty note records "denied in <platform> by <actor>"', async () => {
    for (const note of ['', '   ', undefined]) {
      const { goal, draft } = goalWith(spec(STRONG));
      await service().decideApproval(
        card(goal.id, draft, { decision: 'deny', ...(note === undefined ? {} : { note }) }),
      );
      const row = store.listReviews(goal.id).find((r) => r.kind === 'reject_checks');
      expect(row?.note).toMatch(/^denied in slack by /);
    }
    const { goal, draft } = goalWith(spec(STRONG));
    await service().decideApproval(card(goal.id, draft, { decision: 'deny', note: 'too risky' }));
    expect(store.listReviews(goal.id).find((r) => r.kind === 'reject_checks')?.note).toBe(
      'too risky',
    );
  });

  it('R5 T2 never from channel', async () => {
    const { goal, draft } = goalWith(spec(STRONG, T2_CHECK));
    const svc = service();
    await expect(
      svc.approveDraft(
        approve(goal.id, draft, { via: 'channel', platform: 'slack', operator: true }),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(svc.approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(store.getLock(goal.id)).toBeNull();

    const lock = await svc.approveDraft(approve(goal.id, draft, { operator: true }));
    expect(lock.tier).toBe('T2');
  });

  it('YOLO locks the live draft shape: a fail_to_pass exit-code test with a locked test file is strong', async () => {
    const live: ExecutableCheck = {
      id: 'ci',
      kind: 'test',
      description: 'install and run the CI checks',
      baseline: 'fail_to_pass',
      run: 'npm ci && npx tsc --noEmit && npm test',
      lockFiles: ['tests/a.test.ts'],
      report: 'exit_code',
      network: 'egress',
    };
    const { goal, draft } = goalWith(spec(live));
    // As `createGoalChecksApprover` approves for a YOLO mission: operator, never acknowledging a weak spec.
    const opts = { actor: 'mission:auto', operator: true, acknowledgeWeak: false };
    await service().approveDraft(approve(goal.id, draft, opts));
    expect(store.getLock(goal.id)).not.toBeNull();
  });

  it('weak spec needs acknowledge', async () => {
    const { goal, draft } = goalWith(spec(WEAK));
    const svc = service();
    await expect(svc.approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'weak_spec',
    });
    expect(store.getLock(goal.id)).toBeNull();
    await svc.approveDraft(approve(goal.id, draft, { acknowledgeWeak: true }));
    expect(store.getLock(goal.id)).not.toBeNull();
  });

  describe('autoLock (no park, no resume)', () => {
    it('creator-authored T0 spec is approved at create', async () => {
      const { goal } = goalWith(spec(STRONG), 'creator', 'running');
      expect(await service().autoLock(goal.id)).toBe(true);

      const lock = store.getLock(goal.id);
      expect(lock).toMatchObject({ approvedVia: 'creator', approvedBy: 'owner' });
      expect(store.listReviews(goal.id).map((r) => `${r.kind}:${r.via}`)).toEqual([
        'approve_checks:creator',
      ]);
      expect(store.get(goal.id)?.status).toBe('running');
      expect(resume).not.toHaveBeenCalled();
    });

    it('a creator weak spec is approved with the acknowledgement recorded', async () => {
      const { goal } = goalWith(spec(WEAK), 'creator', 'running');
      expect(await service().autoLock(goal.id)).toBe(true);
      expect(store.listReviews(goal.id)[0]?.note).toContain(
        'weak spec auto-acknowledged by authoring',
      );
    });

    it('creator T1 is approved; creator T2 is left for an operator', async () => {
      const t1 = goalWith(spec(T1_CHECK), 'creator', 'running');
      expect(await service().autoLock(t1.goal.id)).toBe(true);
      const t2 = goalWith(spec(T2_CHECK), 'creator', 'running');
      expect(await service('t0').autoLock(t2.goal.id)).toBe(false);
      expect(store.getLock(t2.goal.id)).toBeNull();
    });

    it('autoApprove t0 records auto_t0 and an audit note', async () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      expect(await service('never').autoLock(goal.id)).toBe(false);
      expect(store.getLock(goal.id)).toBeNull();

      expect(await service('t0').autoLock(goal.id)).toBe(true);
      expect(store.getLock(goal.id)?.approvedVia).toBe('auto_t0');
      const review = store.listReviews(goal.id)[0];
      expect(review).toMatchObject({ kind: 'approve_checks', via: 'auto_t0' });
      expect(review?.note).toContain('autoApprove=t0');
      const event = store.getEvents(goal.id).find((e) => e.eventType === 'review_decided');
      expect(event?.payload).toMatchObject({ via: 'auto_t0', autoApprove: 't0' });
    });

    it('auto_t0 never approves T1, T2 or a weak draft', async () => {
      const svc = service('t0');
      for (const s of [spec(T1_CHECK), spec(STRONG, T2_CHECK), spec(WEAK)]) {
        const { goal } = goalWith(s, 'agent', 'running');
        expect(await svc.autoLock(goal.id)).toBe(false);
        expect(store.getLock(goal.id)).toBeNull();
      }
    });

    it('autoLock: a cancel that lands during buildLock writes no lock', async () => {
      const { goal } = goalWith(spec(STRONG), 'creator', 'running');
      setDuringBuild((g) => store.updateStatus(g.id, 'cancelled'));
      await expect(service().autoLock(goal.id)).rejects.toMatchObject({ code: 'bad_state' });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.get(goal.id)?.status).toBe('cancelled');
      expect(store.listReviews(goal.id)).toEqual([]);
    });

    it('autoLock: an auto_t0 cancel during buildLock writes no lock', async () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      setDuringBuild((g) => store.updateStatus(g.id, 'cancelled'));
      await expect(service('t0').autoLock(goal.id)).rejects.toMatchObject({ code: 'bad_state' });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.get(goal.id)?.status).toBe('cancelled');
      expect(store.listReviews(goal.id)).toEqual([]);
    });

    it('autoLock: a cancel that lands after the re-check is refused inside the lock transaction', async () => {
      const { goal } = goalWith(spec(STRONG), 'creator', 'running');
      const real = store.lockChecksWithDecision.bind(store);
      vi.spyOn(store, 'lockChecksWithDecision').mockImplementation((lock, opts, r, payload) => {
        store.updateStatus(goal.id, 'cancelled');
        return real(lock, opts, r, payload);
      });
      await expect(service().autoLock(goal.id)).rejects.toMatchObject({ code: 'bad_state' });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.get(goal.id)?.status).toBe('cancelled');
    });
  });

  it('rejectDraft goes through the runner: cancel, or run unverified', async () => {
    const a = goalWith(spec(STRONG));
    const svc = service();
    const goal = await svc.rejectDraft({
      goalId: a.goal.id,
      reason: 'wrong checks',
      runUnverified: false,
      actor: 'U1',
      via: 'web',
    });
    expect(reject).toHaveBeenCalledWith(
      a.goal.id,
      expect.objectContaining({ runUnverified: false }),
    );
    expect(goal.id).toBe(a.goal.id);
    expect(store.listReviews(a.goal.id).map((r) => r.kind)).toEqual(['reject_checks']);

    const b = goalWith(spec(STRONG));
    await svc.rejectDraft({
      goalId: b.goal.id,
      reason: 'run it',
      runUnverified: true,
      actor: 'U1',
      via: 'cli',
    });
    // P28: "run unverified" is recorded (a reject_checks review) and the host sweep resumes it.
    expect(reject).toHaveBeenCalledTimes(1);
    expect(store.getLock(b.goal.id)).toBeNull();
    expect(store.listReviews(b.goal.id).map((r) => r.kind)).toEqual(['reject_checks']);
    // M1: the event is what the host sweep orders against the park by seq (goal-runner `decisionRecorded`).
    expect(
      store
        .getEvents(b.goal.id)
        .filter((e) => e.eventType === 'review_decided')
        .map((e) => e.payload.kind),
    ).toEqual(['reject_checks']);
    expect(store.get(b.goal.id)?.status).toBe('awaiting_approval');
  });

  // m2: the review row and the `review_decided` event are one transaction (store.recordReviewDecision).
  it('rejectDraft run-unverified leaves no review row when the event cannot be written', async () => {
    const a = goalWith(spec(STRONG));
    vi.spyOn(store, 'appendEvent').mockImplementation(() => {
      throw new Error('disk full');
    });
    await expect(
      service().rejectDraft({
        goalId: a.goal.id,
        reason: 'run it',
        runUnverified: true,
        actor: 'U1',
        via: 'cli',
      }),
    ).rejects.toThrow('disk full');
    expect(store.listReviews(a.goal.id)).toEqual([]);
  });

  it('rejectDraft records nothing when the goal is no longer parked', async () => {
    const { goal } = goalWith(spec(STRONG));
    reject.mockResolvedValue(false);
    await expect(
      service().rejectDraft({
        goalId: goal.id,
        reason: 'x',
        runUnverified: false,
        actor: 'U1',
        via: 'web',
      }),
    ).rejects.toMatchObject({ code: 'bad_state' });
    expect(store.listReviews(goal.id)).toEqual([]);
  });

  it('rejectDraft with run-unverified is refused once the checks are locked', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    await service().approveDraft(approve(goal.id, draft));
    await expect(
      service().rejectDraft({
        goalId: goal.id,
        reason: 'x',
        runUnverified: true,
        actor: 'U1',
        via: 'web',
      }),
    ).rejects.toMatchObject({ code: 'bad_state' });
    expect(reject).not.toHaveBeenCalled();
  });

  it('refuses to act on a goal that is not awaiting approval', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    store.updateStatus(goal.id, 'running');
    await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'bad_state',
    });
  });
});
