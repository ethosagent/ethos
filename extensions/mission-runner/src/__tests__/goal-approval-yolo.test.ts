// P4 (owner decision 4): under YOLO a mission goal's agent-drafted checks are locked by the mission
// itself, at every tier, as a `decision` event by `mission:auto`; a standard-mode mission never does
// it (the owner approves). Enforcer: `MissionGoalApprover.approveParked`; the lock itself is the
// goal review service's (`GoalReviewService.approveDraft`). A draft it cannot lock is rejected for a fresh
// goal (`checks_redraft`) when the port can. The review decisions are in goal-review-policy.test.ts.

import { describe, expect, it } from 'vitest';
import { CLOSED, rig } from './goal-approval-fixtures';

describe('MissionGoalApprover.approveParked', () => {
  it('YOLO approves a parked goal at any tier and records it as mission:auto', async () => {
    const r = rig();
    await r.run();
    expect(r.approved).toEqual(['g1']);
    expect(r.decisions).toHaveLength(1);
    expect(r.decisions[0]).toMatchObject({
      actor: 'mission:auto',
      tool: 'goal_checks',
      via: 'mission_yolo',
      verdict: 'allow',
      mode: 'yolo',
    });
    expect(String(r.decisions[0]?.reasoning)).toContain('T2');
  });

  it('a standard mission never approves its own goal checks', async () => {
    const r = rig({ mode: 'standard' });
    await r.run();
    expect(r.approved).toEqual([]);
    expect(r.decisions).toEqual([]);
  });

  it('YOLO with allowYolo off never approves', async () => {
    const r = rig({ constitution: CLOSED });
    await r.run();
    expect(r.approved).toEqual([]);
  });

  it('a goal that is not parked is skipped without a record', async () => {
    const r = rig({ results: { g1: { ok: false, code: 'not_parked' } } });
    await r.run();
    expect(r.decisions).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it('a refusal (a weak spec) leaves the goal parked and writes one fyi, once', async () => {
    const r = rig({ results: { g1: { ok: false, code: 'weak_spec' } } });
    await r.run();
    await r.run();
    expect(r.decisions).toEqual([]);
    const fyis = r.events.filter((e) => e.kind === 'fyi');
    expect(fyis).toHaveLength(1);
    expect(fyis[0]?.payload).toMatchObject({
      code: 'goal_awaiting_approval',
      reason_code: 'weak_spec',
    });
  });

  it('a goal parked with no drafted checks is awaiting and says no checks exist, once', async () => {
    const r = rig({ results: { g1: { ok: false, code: 'no_draft' } } });
    expect(await r.run()).toEqual({ awaiting: true, noChecks: true, others: false });
    await r.run();
    const fyis = r.events.filter((e) => e.kind === 'fyi');
    expect(fyis).toHaveLength(1);
    expect(fyis[0]?.payload).toMatchObject({
      code: 'goal_awaiting_approval',
      reason_code: 'no_draft',
      goal_id: 'g1',
    });
  });

  it('a goal in needs_review is reported with its reason, one fyi per goal and reason, and never retried', async () => {
    const reviews: Record<string, { reason: string } | null> = {
      g1: { reason: 'lock_violation: tests/a.test.ts changed' },
    };
    const r = rig({
      results: { g1: { ok: false, code: 'not_parked' } },
      reviewOf: (id) => reviews[id] ?? null,
    });
    const out = await r.run();
    expect(out).toEqual({
      awaiting: false,
      noChecks: false,
      others: false,
      review: { goalId: 'g1', reason: 'lock_violation: tests/a.test.ts changed' },
    });
    await r.run();
    const fyis = r.events.filter((e) => e.kind === 'fyi');
    expect(fyis).toHaveLength(1);
    expect(fyis[0]?.payload).toMatchObject({
      code: 'goal_needs_review',
      goal_id: 'g1',
      reason: 'lock_violation: tests/a.test.ts changed',
    });
    // A new reason on the same goal is a new observation.
    reviews.g1 = { reason: 'verification failed: timeout' };
    await r.run();
    expect(r.events.filter((e) => e.kind === 'fyi')).toHaveLength(2);
    // Read-only: nothing was approved or decided.
    expect(r.decisions).toEqual([]);
  });

  it('a goal that left needs_review reports no review', async () => {
    const r = rig({
      results: { g1: { ok: false, code: 'not_parked' } },
      reviewOf: () => null,
    });
    expect(await r.run()).toEqual({ awaiting: false, noChecks: false, others: false });
    expect(r.events).toEqual([]);
  });

  it('a lock the workspace cannot supply (lock_mismatch) is unlockable, not "other", and writes the fyi once', async () => {
    const r = rig({ results: { g1: { ok: false, code: 'lock_mismatch' } } });
    expect(await r.run()).toEqual({
      awaiting: true,
      noChecks: false,
      others: false,
      unlockable: true,
    });
    await r.run();
    const fyis = r.events.filter((e) => e.kind === 'fyi');
    expect(fyis).toHaveLength(1);
    expect(fyis[0]?.payload).toMatchObject({
      code: 'goal_awaiting_approval',
      reason_code: 'lock_mismatch',
      goal_id: 'g1',
    });
  });

  it('a weak spec is awaiting but not "no checks"', async () => {
    const r = rig({ results: { g1: { ok: false, code: 'weak_spec' } } });
    expect(await r.run()).toEqual({ awaiting: true, noChecks: false, others: true });
  });

  it('one goal with no checks and another with a weak spec reports both', async () => {
    const r = rig({
      items: [
        { id: 'a', state: 'in_goal', goalId: 'g1' },
        { id: 'b', state: 'in_goal', goalId: 'g2' },
      ],
      results: { g1: { ok: false, code: 'no_draft' }, g2: { ok: false, code: 'weak_spec' } },
    });
    expect(await r.run()).toEqual({ awaiting: true, noChecks: true, others: true });
  });

  it('strong drafts parked in awaiting_approval are approved on the very next tick (YOLO)', async () => {
    const r = rig({ results: { g1: { ok: true, tier: 'T1' } } });
    expect(await r.run()).toEqual({ awaiting: false, noChecks: false, others: false });
    expect(r.approved).toEqual(['g1']);
    expect(r.decisions).toHaveLength(1);
  });

  it('only in-goal items with a goal are asked about', async () => {
    const r = rig({
      items: [
        { id: 'a', state: 'done', goalId: 'g0' },
        { id: 'b', state: 'adopted', goalId: null },
        { id: 'c', state: 'in_goal', goalId: 'g2' },
      ],
    });
    await r.run();
    expect(r.approved).toEqual(['g2']);
  });
});

// Plan A2 `checks_redraft`: a YOLO mission rejects a draft it cannot lock (weak spec, no draft, lock mismatch)
// through `port.rejectParked` (never run unverified), so a fresh goal drafts again. Enforcer:
// `MissionGoalApprover.settle` (`#redraft`).
describe('MissionGoalApprover: checks_redraft', () => {
  it.each(['weak_spec', 'no_draft', 'lock_mismatch'])(
    'a %s draft is rejected once, with a decision, and the goal is not left awaiting',
    async (code) => {
      const r = rig({ results: { g1: { ok: false, code } }, rejectResult: { ok: true } });
      expect(await r.run()).toEqual({ awaiting: false, noChecks: false, others: false });
      await r.run();
      expect(r.rejected).toHaveLength(1);
      expect(r.decisions).toHaveLength(1);
      expect(r.decisions[0]).toMatchObject({
        actor: 'mission:auto',
        tool: 'goal_redraft',
        via: 'mission_yolo',
        policy: 'checks_redraft',
        target: 'g1',
      });
      expect(r.events).toEqual([]);
    },
  );

  it('another refusal code is never rejected: it stays parked with its fyi', async () => {
    const r = rig({ results: { g1: { ok: false, code: 'conflict' } }, rejectResult: { ok: true } });
    expect(await r.run()).toEqual({ awaiting: true, noChecks: false, others: true });
    expect(r.rejected).toEqual([]);
  });

  it('a refused rejection falls back to the parked fyi', async () => {
    const r = rig({
      results: { g1: { ok: false, code: 'weak_spec' } },
      rejectResult: { ok: false, code: 'bad_state' },
    });
    expect(await r.run()).toEqual({ awaiting: true, noChecks: false, others: true });
    expect(r.decisions).toEqual([]);
    expect(r.events.map((e) => e.payload.code)).toEqual(['goal_awaiting_approval']);
  });

  it('a standard mission never rejects a draft', async () => {
    const r = rig({
      mode: 'standard',
      results: { g1: { ok: false, code: 'weak_spec' } },
      rejectResult: { ok: true },
    });
    await r.run();
    expect(r.rejected).toEqual([]);
  });
});
