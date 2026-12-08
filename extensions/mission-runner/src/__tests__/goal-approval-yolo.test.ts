// P4 (owner decision 4): under YOLO a mission goal's agent-drafted checks are locked by the mission
// itself, at every tier, as a `decision` event by `mission:auto`; a standard-mode mission never does
// it (the owner approves). Enforcer: `MissionGoalApprover.approveParked`; the lock itself is the
// goal review service's (`GoalReviewService.approveDraft`).

import type { Constitution } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type GoalApprovalPort, MissionGoalApprover } from '../act/goal-approval';
import type { MissionAudit } from '../tell/audit';

const OPEN = { missions: { allowYolo: true } } as unknown as Constitution;
const CLOSED = { missions: { allowYolo: false } } as unknown as Constitution;

type Result = Awaited<ReturnType<GoalApprovalPort['approveParked']>>;

function rig(
  o: {
    mode?: 'yolo' | 'standard';
    constitution?: Constitution;
    results?: Record<string, Result>;
    items?: Array<{ id: string; state: string; goalId: string | null }>;
    reviewOf?: NonNullable<GoalApprovalPort['reviewOf']>;
    decideResult?: Awaited<ReturnType<NonNullable<GoalApprovalPort['decideReview']>>>;
  } = {},
) {
  const approved: string[] = [];
  const decided: Array<{ goalId: string; kind: string; note: string }> = [];
  const decisionRefs: string[] = [];
  const decisions: Array<Record<string, unknown>> = [];
  const events: Array<{ kind: string; refId?: string; payload: Record<string, unknown> }> = [];
  const approver = new MissionGoalApprover({
    view: {
      listBacklog: () =>
        (o.items ?? [{ id: 'p1', state: 'in_goal', goalId: 'g1' }]).map((i) => ({
          sourceKind: 'plan',
          ...i,
        })) as never,
      hasEvent: (_m, kind, refId) =>
        (kind === 'decision' && decisionRefs.includes(refId)) ||
        events.some((e) => e.kind === kind && e.refId === refId),
    },
    constitution: async () => o.constitution ?? OPEN,
    audit: {
      append: (e: {
        kind: string;
        actor: string;
        refId?: string;
        payload: Record<string, unknown>;
      }) => {
        if (e.kind === 'decision') {
          decisions.push({ actor: e.actor, ...e.payload });
          if (e.refId) decisionRefs.push(e.refId);
        } else events.push(e);
        return {} as never;
      },
    } as unknown as Pick<MissionAudit, 'append'>,
    port: {
      approveParked: async (goalId) => {
        approved.push(goalId);
        return o.results?.[goalId] ?? { ok: true, tier: 'T2' };
      },
      ...(o.reviewOf ? { reviewOf: o.reviewOf } : {}),
      decideReview: async (goalId, kind, note) => {
        decided.push({ goalId, kind, note });
        return o.decideResult ?? { ok: true };
      },
    },
  });
  const run = () => approver.approveParked({ id: 'm1', mode: o.mode ?? 'yolo' } as never);
  return { run, approved, decided, decisions, events };
}

describe('MissionGoalApprover.approveParked', () => {
  it('YOLO approves a parked goal at any tier and records it as mission:auto', async () => {
    const r = rig();
    await r.run();
    expect(r.approved).toEqual(['g1']);
    expect(r.decisions).toHaveLength(1);
    expect(r.decisions[0]).toMatchObject({
      actor: 'mission:auto',
      tool: 'goal_checks',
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

// Owner decision: a YOLO mission decides its goals' reviews from the verdict. Enforcer:
// `MissionGoalApprover.approveParked` (decides only when `yoloActive`); the status write is the review
// service's (`GoalReviewService.decideReview`), reached through `port.decideReview`.
describe('MissionGoalApprover: YOLO decides a goal in needs_review', () => {
  const NOT_PARKED = { g1: { ok: false, code: 'not_parked' } } as const;
  const review = (
    o: {
      score?: number;
      failed?: number;
      passed?: number;
      unverified?: number;
      used?: number;
      max?: number;
      reason?: string;
    } = {},
  ) => ({
    reason: o.reason ?? 'test_infra_changed: package.json changed',
    verdict: {
      score: o.score ?? 1,
      threshold: 0.8,
      passed: o.passed ?? 2,
      failed: o.failed ?? 0,
      unverified: o.unverified ?? 0,
    },
    attemptsUsed: o.used ?? 1,
    maxAttempts: o.max ?? 3,
  });

  it('a passing verdict is auto-accepted through the review service, with a decision event', async () => {
    const r = rig({ results: NOT_PARKED, reviewOf: () => review() });
    const out = await r.run();
    expect(r.decided).toEqual([{ goalId: 'g1', kind: 'accept', note: expect.any(String) }]);
    expect(r.decisions).toHaveLength(1);
    expect(r.decisions[0]).toMatchObject({
      actor: 'mission:auto',
      verdict: 'allow',
      mode: 'yolo',
      tool: 'goal_review',
      target: 'g1',
      alternatives: ['leave the goal for the owner to review'],
    });
    expect(String(r.decisions[0]?.reasoning)).toContain('test_infra_changed');
    expect(String(r.decisions[0]?.reasoning)).toContain('1');
    // Decided: nothing waits for the owner, so no blocked code and no fyi.
    expect(out.review).toBeUndefined();
    expect(r.events).toEqual([]);
  });

  it('a score-0 verdict with attempts left is auto-retried', async () => {
    const r = rig({
      results: NOT_PARKED,
      reviewOf: () => review({ score: 0, failed: 1, passed: 0, used: 1, max: 3 }),
    });
    await r.run();
    expect(r.decided.map((d) => d.kind)).toEqual(['retry']);
    expect(r.decisions[0]).toMatchObject({ tool: 'goal_review', target: 'g1' });
    expect(String(r.decisions[0]?.reasoning)).toContain('0');
  });

  it('a score-0 verdict with no attempts left is auto-rejected', async () => {
    const r = rig({
      results: NOT_PARKED,
      reviewOf: () => review({ score: 0, failed: 1, passed: 0, used: 3, max: 3 }),
    });
    await r.run();
    expect(r.decided.map((d) => d.kind)).toEqual(['reject']);
    expect(r.decisions).toHaveLength(1);
  });

  it('a failing criterion, a score under the threshold, or nothing passed is not a pass', async () => {
    for (const o of [{ failed: 1 }, { score: 0.5 }, { passed: 0, unverified: 2 }] as const) {
      const r = rig({ results: NOT_PARKED, reviewOf: () => review(o) });
      await r.run();
      expect(r.decided.map((d) => d.kind)).toEqual(['retry']);
    }
  });

  it('an unverified criterion is neither a failure nor a pass', async () => {
    const r = rig({ results: NOT_PARKED, reviewOf: () => review({ unverified: 1 }) });
    await r.run();
    expect(r.decided.map((d) => d.kind)).toEqual(['accept']);
  });

  it('a standard mission is untouched: the blocked code opens, no decision', async () => {
    const r = rig({ mode: 'standard', results: NOT_PARKED, reviewOf: () => review() });
    const out = await r.run();
    expect(r.decided).toEqual([]);
    expect(r.decisions).toEqual([]);
    expect(r.approved).toEqual([]);
    expect(out.review).toMatchObject({ goalId: 'g1' });
    expect(r.events.map((e) => e.payload.code)).toEqual(['goal_needs_review']);
  });

  it('a second tick on the same attempt makes no second decision', async () => {
    const r = rig({ results: NOT_PARKED, reviewOf: () => review({ score: 0, failed: 1 }) });
    await r.run();
    const out = await r.run();
    expect(r.decided).toHaveLength(1);
    expect(r.decisions).toHaveLength(1);
    expect(out.review).toBeUndefined();
  });

  it('a new attempt of the same goal is decided again', async () => {
    let used = 1;
    const r = rig({
      results: NOT_PARKED,
      reviewOf: () => review({ score: 0, failed: 1, used }),
    });
    await r.run();
    used = 2;
    await r.run();
    expect(r.decided.map((d) => d.kind)).toEqual(['retry', 'retry']);
  });

  it('a refused decision opens the blocked code with the reason and records no decision', async () => {
    const r = rig({
      results: NOT_PARKED,
      reviewOf: () => review(),
      decideResult: { ok: false, code: 'bad_state' },
    });
    const out = await r.run();
    expect(r.decisions).toEqual([]);
    expect(out.review).toMatchObject({
      goalId: 'g1',
      reason: 'test_infra_changed: package.json changed',
    });
    expect(r.events.map((e) => e.payload.code)).toEqual(['goal_needs_review']);
  });

  it('a review with no verdict facts is only reported, never decided', async () => {
    const r = rig({ results: NOT_PARKED, reviewOf: () => ({ reason: 'x' }) });
    const out = await r.run();
    expect(r.decided).toEqual([]);
    expect(out.review).toMatchObject({ goalId: 'g1' });
  });
});
