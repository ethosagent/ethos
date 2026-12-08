// P4: the YOLO approval port approves as mission:auto with the operator flag and never acknowledges a
// weak spec. Enforcer: `createGoalChecksApprover` (the review service's own checks do the rest).

import { describe, expect, it } from 'vitest';
import {
  createGoalChecksApprover,
  createGoalChecksApproverOver,
  type GoalChecksReview,
} from '../mission-goal-approval';

function rig(o: { status?: string; draft?: boolean; throws?: unknown } = {}) {
  const calls: Array<Parameters<GoalChecksReview['approveDraft']>[0]> = [];
  const port = createGoalChecksApprover({
    store: {
      get: () => ({ status: o.status ?? 'awaiting_approval' }) as never,
      latestDraft: () => (o.draft === false ? null : ({ rev: 3, draftSha256: 'abc' } as never)),
    },
    review: {
      approveDraft: async (input) => {
        calls.push(input);
        if (o.throws !== undefined) throw o.throws;
        return { tier: 'T2' };
      },
    },
  });
  return { port, calls };
}

describe('createGoalChecksApprover', () => {
  it('approves the latest draft as mission:auto, operator true, weak never acknowledged', async () => {
    const r = rig();
    expect(await r.port.approveParked('g1')).toEqual({ ok: true, tier: 'T2' });
    expect(r.calls).toEqual([
      {
        goalId: 'g1',
        rev: 3,
        draftSha256: 'abc',
        actor: 'mission:auto',
        via: 'cli',
        operator: true,
        acknowledgeWeak: false,
      },
    ]);
  });

  it('a goal that is not parked or has no draft is not approved', async () => {
    const running = rig({ status: 'running' });
    expect(await running.port.approveParked('g1')).toEqual({ ok: false, code: 'not_parked' });
    expect(running.calls).toEqual([]);
    expect(await rig({ draft: false }).port.approveParked('g1')).toEqual({
      ok: false,
      code: 'no_draft',
    });
  });

  it('a review-service refusal is its code, any other error approve_failed', async () => {
    const weak = Object.assign(new Error('no strong check'), { code: 'weak_spec' });
    expect(await rig({ throws: weak }).port.approveParked('g1')).toEqual({
      ok: false,
      code: 'weak_spec',
    });
    expect(await rig({ throws: 'boom' }).port.approveParked('g1')).toEqual({
      ok: false,
      code: 'approve_failed',
    });
  });
});

describe('createGoalChecksApprover reviewOf (read-only)', () => {
  const portOver = (status: string, events: Array<{ eventType: string; payload: unknown }>) =>
    createGoalChecksApprover({
      store: {
        get: () => ({ status }) as never,
        latestDraft: () => null,
        getEvents: () => events as never,
      },
      review: {
        approveDraft: async () => {
          throw new Error('reviewOf must not approve');
        },
      },
    });

  it('a goal in needs_review answers the reason of its newest review_requested', () => {
    const port = portOver('needs_review', [
      { eventType: 'review_requested', payload: { reason: 'old' } },
      { eventType: 'tool_start', payload: {} },
      { eventType: 'review_requested', payload: { reason: 'lock_violation: tests/a.test.ts' } },
    ]);
    expect(port.reviewOf?.('g1')).toEqual({ reason: 'lock_violation: tests/a.test.ts' });
  });

  it('any other status, or no reason on record, answers null or an empty reason', () => {
    expect(portOver('running', [])?.reviewOf?.('g1')).toBeNull();
    expect(portOver('needs_review', [])?.reviewOf?.('g1')).toEqual({ reason: '' });
  });
});

// A class-backed store reads `this.db`: handing its methods to the approver unbound threw
// "Cannot read properties of undefined (reading 'prepare')" every tick (live, auth-flow-local).
describe('createGoalChecksApproverOver', () => {
  class SqliteLikeStore {
    readonly db = { prepare: () => ({ rev: 3, draftSha256: 'abc' }) };
    get() {
      return { status: 'awaiting_approval' } as never;
    }
    latestDraft() {
      return this.db.prepare() as never;
    }
  }

  it('calls the goal store methods bound to the store', async () => {
    const port = createGoalChecksApproverOver(new SqliteLikeStore(), {
      approveDraft: async () => ({ tier: 'T2' }),
    });
    expect(await port.approveParked('g1')).toEqual({ ok: true, tier: 'T2' });
  });
});
