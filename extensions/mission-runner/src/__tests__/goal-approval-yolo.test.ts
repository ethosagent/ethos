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
    reviewOf?: (goalId: string) => { reason: string } | null;
  } = {},
) {
  const approved: string[] = [];
  const decisions: Array<Record<string, unknown>> = [];
  const events: Array<{ kind: string; refId?: string; payload: Record<string, unknown> }> = [];
  const approver = new MissionGoalApprover({
    view: {
      listBacklog: () =>
        (o.items ?? [{ id: 'p1', state: 'in_goal', goalId: 'g1' }]).map((i) => ({
          sourceKind: 'plan',
          ...i,
        })) as never,
      hasEvent: (_m, kind, refId) => events.some((e) => e.kind === kind && e.refId === refId),
    },
    constitution: async () => o.constitution ?? OPEN,
    audit: {
      append: (e: {
        kind: string;
        actor: string;
        refId?: string;
        payload: Record<string, unknown>;
      }) => {
        if (e.kind === 'decision') decisions.push({ actor: e.actor, ...e.payload });
        else events.push(e);
        return {} as never;
      },
    } as unknown as Pick<MissionAudit, 'append'>,
    port: {
      approveParked: async (goalId) => {
        approved.push(goalId);
        return o.results?.[goalId] ?? { ok: true, tier: 'T2' };
      },
      ...(o.reviewOf ? { reviewOf: o.reviewOf } : {}),
    },
  });
  const run = () => approver.approveParked({ id: 'm1', mode: o.mode ?? 'yolo' } as never);
  return { run, approved, decisions, events };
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
