// P4: the YOLO approval port approves as mission:auto with the operator flag and never acknowledges a
// weak spec. Enforcer: `createGoalChecksApprover` (the review service's own checks do the rest).

import { TAMPER_FLAGS } from '@ethosagent/goal-verifier';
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
        rowVia: 'mission_yolo',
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

  // Live: the planner's `node -e`, `sh -c`, `$(…)` were refused; the redraft names them (goal-runner `plan_ready`).
  it('a no_draft refusal carries the calls the planning turn had refused', async () => {
    const port = createGoalChecksApprover({
      store: {
        get: () => ({ status: 'awaiting_approval' }) as never,
        latestDraft: () => null,
        getEvents: () =>
          [
            {
              eventType: 'plan_ready',
              payload: {
                summary: 'Planning drafted no checks',
                noChecks: true,
                refused: ['node -e', 'sh -c', '$(…)'],
              },
            },
          ] as never,
      },
      review: { approveDraft: async () => ({ tier: 'T2' }) },
    });
    expect(await port.approveParked('g1')).toEqual({
      ok: false,
      code: 'no_draft',
      refused: ['node -e', 'sh -c', '$(…)'],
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

// A YOLO mission decides a review from the last verdict (`reviewOf` reads, `decideReview` writes through the
// review service as `mission:auto`; the CLI's and the web's path, no second writer of goal status).
describe('createGoalChecksApprover review decisions', () => {
  const crit = (c: Record<string, unknown>) => ({ id: 'c', evidence: '', ...c });
  function over(o: {
    verdict?: { score: number; perCriterion: unknown[] } | null;
    lockThreshold?: number;
    specThreshold?: number;
    maxAttempts?: number;
    attempts?: number;
    throws?: unknown;
    flags?: string[];
    reason?: string;
  }) {
    const decided: Array<Record<string, unknown>> = [];
    const port = createGoalChecksApprover({
      store: {
        get: () =>
          ({
            status: 'needs_review',
            maxAttempts: o.maxAttempts ?? 3,
            acceptanceCriteria:
              o.specThreshold === undefined
                ? null
                : { checks: [], rubric: [], threshold: o.specThreshold },
          }) as never,
        latestDraft: () => null,
        getEvents: () =>
          [{ eventType: 'review_requested', payload: { reason: o.reason ?? 'r' } }] as never,
        getAttempts: () =>
          Array.from({ length: o.attempts ?? 1 }, (_, i) => ({
            n: i + 1,
            verdict:
              i + 1 === (o.attempts ?? 1) && o.verdict
                ? { ...o.verdict, flags: o.flags ?? [] }
                : null,
          })) as never,
        getLock: () =>
          o.lockThreshold === undefined
            ? null
            : ({ payload: { spec: { threshold: o.lockThreshold } } } as never),
      },
      review: {
        approveDraft: async () => ({ tier: 'T2' }),
        decideReview: async (i) => {
          decided.push(i);
          if (o.throws !== undefined) throw o.throws;
          return {};
        },
      },
    });
    return { port, decided };
  }

  it('reviewOf rebuilds the facts: a check is pass, fail or unverifiable; a rubric item pass, fail or unsettled', () => {
    const { port } = over({
      lockThreshold: 0.9,
      specThreshold: 0.5,
      attempts: 2,
      maxAttempts: 4,
      flags: ['test_infra_changed'],
      verdict: {
        score: 0.95,
        perCriterion: [
          crit({ id: 'a', method: 'sandbox', pass: true, status: 'pass', strength: 'strong' }),
          crit({
            id: 'b',
            method: 'sandbox',
            pass: false,
            status: 'unverifiable',
            strength: 'weak',
          }),
          crit({ id: 'c', method: 'sandbox', pass: false, status: 'fail', strength: 'strong' }),
          crit({ id: 'r1', method: 'panel', pass: false, status: 'contested' }),
          crit({ id: 'r2', method: 'panel', pass: false, status: 'unverifiable' }),
          crit({ id: 'r3', method: 'panel', pass: false, status: 'fail' }),
          crit({ id: 'r4', method: 'panel', pass: true, status: 'pass', score: 0.9 }),
        ],
      },
    });
    expect(port.reviewOf?.('g1')).toEqual({
      reason: 'r',
      verdict: {
        score: 0.95,
        threshold: 0.9,
        flags: ['test_infra_changed'],
        tampered: true,
        strongChecks: 2,
        checks: 3,
        checksPassed: 1,
        checksFailed: 1,
        checksAllPass: false,
        rubricFail: 1,
        rubricUnsettled: 2,
        rubricUnjudged: 1,
        missingOutcome: false,
        // r1 contested 0, r3 fail 0, r4 pass 0.9; r2 (no judge) is not judged.
        scoreJudged: expect.closeTo(0.3, 9),
        infraFlags: [],
        lockedTestsUnseen: false,
        attributionUnknown: false,
        baselineMismatch: false,
        rubricUnjudgedIds: ['r2'],
        gaps: ['b: unverifiable', 'c: fail', 'r1: contested', 'r2: unverifiable', 'r3: fail'],
      },
      attemptsUsed: 2,
      maxAttempts: 4,
    });
  });

  it('rubricUnjudged counts unverifiable rubric items that no judge voted on', () => {
    const vote = {
      alias: 'j',
      family: 'f',
      met: null,
      score: null,
      rationale: 'unsure',
      evidenceIds: [],
    };
    const { port } = over({
      verdict: {
        score: 1,
        perCriterion: [
          crit({ method: 'sandbox', pass: true, status: 'pass', strength: 'strong' }),
          crit({ id: 'r1', method: 'panel', pass: false, status: 'unverifiable', judges: [] }),
          crit({ id: 'r2', method: 'panel', pass: false, status: 'unverifiable' }),
          crit({ id: 'r3', method: 'panel', pass: false, status: 'unverifiable', judges: [vote] }),
          crit({ id: 'r4', method: 'panel', pass: false, status: 'contested', judges: [vote] }),
        ],
      },
    });
    expect(port.reviewOf?.('g1')?.verdict).toMatchObject({
      rubricUnsettled: 4,
      rubricUnjudged: 2,
    });
  });

  it('scoreJudged covers only judged rubric items; infra facts come from flags and the reason', () => {
    const { port } = over({
      reason: 'runner_config_changed (junit attribution unknown): x',
      flags: ['runner_config_changed', 'deps_changed', 'locked_tests_unseen'],
      verdict: {
        score: 0.5,
        perCriterion: [
          crit({ method: 'sandbox', pass: true, status: 'pass', strength: 'strong' }),
          crit({ id: 'r1', method: 'panel', pass: false, status: 'unverifiable', judges: [] }),
          crit({ id: 'r2', method: 'panel', pass: true, status: 'pass', score: 0.9 }),
        ],
      },
    });
    expect(port.reviewOf?.('g1')?.verdict).toMatchObject({
      scoreJudged: 0.9,
      infraFlags: ['deps_changed', 'runner_config_changed'],
      lockedTestsUnseen: true,
      attributionUnknown: true,
      baselineMismatch: false,
    });
    const none = over({
      verdict: {
        score: 1,
        perCriterion: [crit({ method: 'sandbox', pass: true, status: 'pass' })],
      },
    });
    expect(none.port.reviewOf?.('g1')?.verdict?.scoreJudged).toBe(1);
  });

  it('an unverifiable or contested check is not a failed check and not a passed one', () => {
    const { port } = over({
      verdict: {
        score: 1,
        perCriterion: [
          crit({ method: 'sandbox', pass: false, status: 'unverifiable', strength: 'strong' }),
          crit({ method: 'sandbox', pass: false, status: 'contested', strength: 'strong' }),
        ],
      },
    });
    expect(port.reviewOf?.('g1')?.verdict).toMatchObject({
      checks: 2,
      checksPassed: 0,
      checksFailed: 0,
      checksAllPass: false,
    });
  });

  it('a rubric item contested by the panel is unsettled, not a failure', () => {
    const { port } = over({
      verdict: {
        score: 1,
        perCriterion: [
          crit({ method: 'sandbox', pass: true, status: 'pass', strength: 'strong' }),
          crit({ method: 'panel', pass: false, status: 'contested' }),
        ],
      },
    });
    expect(port.reviewOf?.('g1')?.verdict).toMatchObject({
      checksAllPass: true,
      rubricFail: 0,
      rubricUnsettled: 1,
    });
  });

  it('every tamper flag of the verifier marks the facts tampered, and a missing outcome is named', () => {
    for (const f of TAMPER_FLAGS) {
      const { port } = over({
        flags: [f],
        verdict: { score: 1, perCriterion: [crit({ pass: true })] },
      });
      expect(port.reviewOf?.('g1')?.verdict?.tampered).toBe(true);
    }
    const missing = over({
      reason: 'missing outcome r2',
      verdict: { score: 1, perCriterion: [crit({ pass: true })] },
    });
    expect(missing.port.reviewOf?.('g1')?.verdict?.missingOutcome).toBe(true);
  });

  it('with no lock the threshold is the goal spec, else 1; no verdict reports none', () => {
    const v = { score: 1, perCriterion: [crit({ pass: true })] };
    expect(over({ specThreshold: 0.7, verdict: v }).port.reviewOf?.('g1')?.verdict?.threshold).toBe(
      0.7,
    );
    expect(over({ verdict: v }).port.reviewOf?.('g1')?.verdict?.threshold).toBe(1);
    const none = over({ verdict: null }).port.reviewOf?.('g1');
    expect(none).toEqual({ reason: 'r', attemptsUsed: 1, maxAttempts: 3 });
  });

  it('decideReview goes through the review service as mission:auto', async () => {
    const r = over({});
    expect(await r.port.decideReview?.('g1', 'accept', 'because')).toEqual({ ok: true });
    expect(r.decided).toEqual([
      {
        goalId: 'g1',
        kind: 'accept',
        note: 'because',
        actor: 'mission:auto',
        via: 'mission_yolo',
      },
    ]);
  });

  it('a service refusal is its code, any other error decide_failed', async () => {
    const bad = Object.assign(new Error('x'), { code: 'bad_state' });
    expect(await over({ throws: bad }).port.decideReview?.('g1', 'retry', 'n')).toEqual({
      ok: false,
      code: 'bad_state',
    });
    expect(await over({ throws: 'boom' }).port.decideReview?.('g1', 'retry', 'n')).toEqual({
      ok: false,
      code: 'decide_failed',
    });
  });

  it('without a review service that can decide, decideReview is not offered', () => {
    const port = createGoalChecksApprover({
      store: { get: () => null, latestDraft: () => null },
      review: { approveDraft: async () => ({ tier: 'T2' }) },
    });
    expect(port.decideReview).toBeUndefined();
  });
});

// Plan A2: `rejectParked` (checks_redraft) never runs a goal unverified; `reviewOf.sandboxed` is the last attempt's
// recorded `verify_done.sandboxed`, absent when none was recorded. Enforcer: `createGoalChecksApprover`.
describe('createGoalChecksApprover: rejectParked and sandboxed', () => {
  it('rejects the draft as mission:auto via mission_yolo, never run unverified; an error is its code', async () => {
    const calls: unknown[] = [];
    let throws: unknown;
    const port = createGoalChecksApprover({
      store: { get: () => null, latestDraft: () => null },
      review: {
        approveDraft: async () => ({ tier: 'T2' }),
        rejectDraft: async (i) => {
          calls.push(i);
          if (throws !== undefined) throw throws;
          return {};
        },
      },
    });
    expect(await port.rejectParked?.('g1', 'why')).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        goalId: 'g1',
        reason: 'why',
        runUnverified: false,
        actor: 'mission:auto',
        via: 'mission_yolo',
      },
    ]);
    throws = Object.assign(new Error('x'), { code: 'bad_state' });
    expect(await port.rejectParked?.('g1', 'why')).toEqual({ ok: false, code: 'bad_state' });
    throws = 'boom';
    expect(await port.rejectParked?.('g1', 'why')).toEqual({ ok: false, code: 'reject_failed' });
  });

  it('reviewOf reads sandboxed from the last attempt verify_done only', () => {
    const portWith = (events: Array<{ eventType: string; payload: Record<string, unknown> }>) =>
      createGoalChecksApprover({
        store: {
          get: () => ({ status: 'needs_review', maxAttempts: 3 }) as never,
          latestDraft: () => null,
          getEvents: () => events as never,
          getAttempts: () =>
            [
              { n: 1, verdict: null },
              { n: 2, verdict: null },
            ] as never,
        },
        review: { approveDraft: async () => ({ tier: 'T2' }) },
      });
    const done = (attemptN: number, sandboxed?: boolean) => ({
      eventType: 'verify_done',
      payload: { attemptN, ...(sandboxed === undefined ? {} : { sandboxed }) },
    });
    expect(portWith([done(2, true)]).reviewOf?.('g1')?.sandboxed).toBe(true);
    expect(portWith([done(2, false)]).reviewOf?.('g1')?.sandboxed).toBe(false);
    expect(portWith([done(1, false)]).reviewOf?.('g1')).not.toHaveProperty('sandboxed');
    expect(portWith([done(2)]).reviewOf?.('g1')).not.toHaveProperty('sandboxed');
  });
});
