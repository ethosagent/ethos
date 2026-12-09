import type { BacklogItem, GoalStatus, MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { ETHOS_BUG_PARK, ITEM_SKIP_TOOL } from '../retry-item';
import { GOAL_PHASE_WORDS, GOAL_PHASES, goalPhaseOf, itemRoleOf } from '../tell/goal-phase';

// Plan B1: one case per phase of `goalPhaseOf`, plus the item roles (verify, fix, work).

let seq = 0;
const ev = (over: Partial<MissionEvent> & { payload?: unknown }): MissionEvent => {
  seq += 1;
  const { payload, ...rest } = over;
  return {
    id: `e${seq}`,
    missionId: 'm1',
    traceId: 't',
    parentId: null,
    kind: 'fyi',
    actor: 'system',
    refStore: null,
    refId: null,
    payloadJson: JSON.stringify(payload ?? {}),
    redacted: false,
    at: `2026-12-09T00:00:${String(seq).padStart(2, '0')}.000Z`,
    ...rest,
  };
};

const item = (over: Partial<BacklogItem> = {}): BacklogItem => ({
  id: 'plan-a',
  missionId: 'm1',
  versionId: 'v1',
  milestoneId: null,
  sourceKind: 'plan',
  sourceRef: null,
  title: 'Auth API',
  bodyMd: '',
  kind: 'code',
  rank: 1,
  state: 'in_goal',
  decisionEventId: null,
  goalId: 'g1',
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
  ...over,
});

const goal = (status: GoalStatus, errorText: string | null = null) => ({ status, errorText });
const last = (
  eventType:
    | 'plan_start'
    | 'checks_drafted'
    | 'checks_locked'
    | 'attempt_start'
    | 'verify_start'
    | 'review_requested',
  attemptN?: number,
) => ({
  eventType,
  payload: attemptN === undefined ? {} : { attemptN },
});

const diagnosis = (over: Record<string, unknown> = {}) =>
  ev({
    kind: 'item_diagnosed',
    actor: 'mission:auto',
    payload: {
      item_id: 'plan-a',
      goal_id: 'g1',
      cause: 'test_failure',
      rule: 'r1',
      summary: 'a unit test failed',
      evidence_excerpt: 'x',
      action: 'retry',
      fix: 'fix the test',
      ethos_bug: false,
      counted: true,
      ...over,
    },
  });

describe('goalPhaseOf: one case per phase', () => {
  it('not_started: an adopted item with no retries', () => {
    expect(goalPhaseOf(item({ state: 'adopted', goalId: null }), null, null, []).phase).toBe(
      'not_started',
    );
  });

  it('planning: the goal is planning', () => {
    expect(goalPhaseOf(item(), goal('planning'), last('plan_start'), []).phase).toBe('planning');
  });

  it('awaiting_checks: the goal waits for its checks to be locked', () => {
    expect(goalPhaseOf(item(), goal('awaiting_approval'), null, []).phase).toBe('awaiting_checks');
  });

  it('after the plan, never "Planning": drafted checks wait, locked checks start the attempt', () => {
    // Live: plan_start, plan_ready, checks_drafted, checks_locked, (10 s), attempt_start; the goal
    // row is `running` the whole time, so the phase comes from the newest structural event.
    expect(goalPhaseOf(item(), goal('running'), last('checks_drafted'), [])).toEqual({
      phase: 'awaiting_checks',
    });
    expect(goalPhaseOf(item(), goal('running'), last('checks_locked'), [])).toEqual({
      phase: 'running',
    });
  });

  it('running: the newest structural event is attempt_start, with its attempt number', () => {
    expect(goalPhaseOf(item(), goal('running'), last('attempt_start', 2), [])).toEqual({
      phase: 'running',
      attempt: 2,
    });
  });

  it('verifying: verify_start while running, or a judging goal', () => {
    expect(goalPhaseOf(item(), goal('running'), last('verify_start', 1), []).phase).toBe(
      'verifying',
    );
    expect(goalPhaseOf(item(), goal('judging'), null, []).phase).toBe('verifying');
  });

  it('in_review: a goal that needs review', () => {
    expect(goalPhaseOf(item(), goal('needs_review'), last('review_requested', 3), []).phase).toBe(
      'in_review',
    );
  });

  it('retrying: a retrying goal, or an adopted item the mission retried', () => {
    expect(goalPhaseOf(item(), goal('retrying'), null, []).phase).toBe('retrying');
    const retried = ev({ kind: 'decision', refId: 'plan-a', payload: { decision: 'retry' } });
    const p = goalPhaseOf(item({ state: 'adopted' }), null, null, [retried]);
    expect(p.phase).toBe('retrying');
    expect(p.reason).toContain('retry 1');
  });

  it('landing: a completed goal whose item is still in_goal', () => {
    expect(goalPhaseOf(item(), goal('completed'), null, []).phase).toBe('landing');
  });

  it('done: the item is done', () => {
    expect(goalPhaseOf(item({ state: 'done' }), goal('completed'), null, []).phase).toBe('done');
  });

  it('diagnosing: a failed item whose current goal has no diagnosis yet', () => {
    expect(goalPhaseOf(item({ state: 'failed' }), goal('failed'), null, []).phase).toBe(
      'diagnosing',
    );
  });

  it('failed: a failed item with a diagnosis names its summary and fix', () => {
    const p = goalPhaseOf(item({ state: 'failed' }), goal('failed'), null, [diagnosis()]);
    expect(p.phase).toBe('failed');
    expect(p.reason).toBe('a unit test failed; fix the test');
  });

  it('failed: a failed goal behind an in_goal item reads its error text', () => {
    const p = goalPhaseOf(item(), goal('exhausted', 'ran out of attempts'), null, []);
    expect(p).toEqual({ phase: 'failed', reason: 'ran out of attempts' });
  });

  it('blocked + ethosBug: a diagnosis of a suspected Ethos bug, and the Ethos-bug park', () => {
    const d = diagnosis({ ethos_bug: true, summary: 'provider stream error' });
    const failed = goalPhaseOf(item({ state: 'failed' }), goal('failed'), null, [d]);
    expect(failed).toEqual({
      phase: 'blocked',
      ethosBug: true,
      reason: 'suspected Ethos bug: provider stream error',
    });
    const park = ev({
      kind: 'decision',
      actor: 'mission:auto',
      refId: 'plan-a',
      payload: { decision: 'park', tool: ETHOS_BUG_PARK, reason: 'provider stream error' },
    });
    const parked = goalPhaseOf(item({ state: 'parked' }), goal('failed'), null, [d, park]);
    expect(parked.phase).toBe('blocked');
    expect(parked.ethosBug).toBe(true);
  });

  it('blocked: a goal that asked a question, and an owner park', () => {
    expect(goalPhaseOf(item(), goal('needs_clarification'), null, []).phase).toBe('blocked');
    const p = goalPhaseOf(item({ state: 'parked' }), null, null, []);
    expect(p).toEqual({ phase: 'blocked', reason: 'parked' });
  });

  it('skipped: an item the mission skipped, with its reason', () => {
    const skip = ev({
      kind: 'decision',
      actor: 'mission:auto',
      refId: 'plan-a',
      payload: { decision: 'reject', tool: ITEM_SKIP_TOOL, reason: 'three runs failed' },
    });
    const p = goalPhaseOf(item({ state: 'rejected' }), goal('failed'), null, [skip]);
    expect(p).toEqual({ phase: 'skipped', reason: 'three runs failed' });
  });

  it('every phase has a word', () => {
    for (const p of GOAL_PHASES) expect(GOAL_PHASE_WORDS[p].length).toBeGreaterThan(0);
  });
});

describe('itemRoleOf', () => {
  it('the verify item by its id, a fix item by its backlog_item role, else work', () => {
    expect(itemRoleOf(item({ id: 'vv-v1-abc' }), [])).toBe('verify');
    const fixEvent = ev({
      kind: 'backlog_item',
      refId: 'vfix-1',
      payload: { role: 'version_fix' },
    });
    expect(itemRoleOf(item({ id: 'vfix-1' }), [fixEvent])).toBe('fix');
    expect(itemRoleOf(item(), [fixEvent])).toBe('work');
  });
});
