// Plan A2: a YOLO mission decides its goals' reviews with ONE rule, `yoloReviewPolicy` (goal-approval.ts):
// accept (with what it waived), retry with specific feedback, reject (tamper, lock reset) or skip; never a review
// left for a person while YOLO can decide. `autoLandable` (the merge gate) is `action === 'accept'`, so the
// approver and the gate cannot disagree. Enforcers: `yoloReviewPolicy`, `MissionGoalApprover.#decide` (one decision
// event per goal and attempt); the status write is the review service's (`port.decideReview`).

import { describe, expect, it } from 'vitest';
import { autoLandable, yoloReviewPolicy } from '../act/goal-approval';
import { ITEM_SKIP_TOOL } from '../retry-item';
import { review, rig } from './goal-approval-fixtures';

const NOT_PARKED = { g1: { ok: false, code: 'not_parked' } } as const;
const policy = (r: ReturnType<typeof review>, attemptsLeft = true) =>
  yoloReviewPolicy(r.verdict, {
    attemptsLeft,
    reason: r.reason,
    ...(r.sandboxed === undefined ? {} : { sandboxed: r.sandboxed }),
  });

describe('yoloReviewPolicy: one row per rule', () => {
  it.each([
    ['a host-verified attempt', { sandboxed: false }, 'skip', 'item_skip'],
    ['a lock violation', { flags: ['lock_violation'], tampered: true }, 'reject', 'reject_tamper'],
    [
      'a lock violation that is the runner baseline mismatch',
      { flags: ['lock_violation'], tampered: true, baselineMismatch: true },
      'reject',
      'reject_lock_reset',
    ],
    [
      'test infra changed',
      { flags: ['test_infra_changed'], tampered: true },
      'reject',
      'reject_tamper',
    ],
    ['a locked test that ran no case', { lockedTestsUnseen: true }, 'retry', 'retry_unseen'],
    ['a weak spec flag', { flags: ['weak_spec'] }, 'skip', 'item_skip'],
    ['no strong check', { strongChecks: 0 }, 'skip', 'item_skip'],
    ['a missing outcome', { missingOutcome: true }, 'retry', 'retry_specific'],
    ['an unverifiable check', { checksPassed: 1 }, 'retry', 'retry_specific'],
    ['a failing check', { checksPassed: 1, checksFailed: 1 }, 'retry', 'retry_specific'],
    ['no check at all', { checks: 0, strongChecks: 1 }, 'retry', 'retry_specific'],
    ['a failed rubric item', { rubricFail: 1 }, 'retry', 'retry_specific'],
    ['an unjudged item, judged score met', { rubricUnjudged: 1 }, 'accept', 'accept_unjudged'],
    [
      'an unjudged item, judged score low',
      { rubricUnjudged: 1, scoreJudged: 0.5 },
      'retry',
      'retry_specific',
    ],
    ['a score under the threshold', { score: 0.5 }, 'retry', 'retry_specific'],
    [
      'a runner config change',
      { flags: ['runner_config_changed'], infraFlags: ['runner_config_changed'] },
      'accept',
      'accept_runner_config',
    ],
    [
      'a dependency change',
      { flags: ['deps_changed'], infraFlags: ['deps_changed'] },
      'accept',
      'accept_deps',
    ],
    ['a contested rubric item', { rubricUnsettled: 1 }, 'accept', 'accept'],
  ] as const)('%s: %s (%s)', (_name, o, action, rule) => {
    const d = policy(review(o));
    expect(d.action).toBe(action);
    expect(d.policy).toBe(rule);
  });

  it('a retry with no attempt left rejects the goal so a fresh goal retries the item (item_retry), never a skip', () => {
    const d = policy(review({ score: 0.5, gaps: ['c2: the junit report is missing'] }), false);
    expect(d).toMatchObject({ action: 'reject', policy: 'item_retry' });
    expect(d.feedback).toContain('c2: the junit report is missing');
    expect(policy(review({ lockedTestsUnseen: true }), false).policy).toBe('item_retry');
  });

  it('a retry carries the gaps as feedback; an unseen-tests retry names the runner config', () => {
    const d = policy(review({ checksPassed: 1, checksFailed: 1, gaps: ['c2: exit 1'] }));
    expect(d.feedback).toContain('c2: exit 1');
    expect(policy(review({ lockedTestsUnseen: true })).feedback).toContain('excluded locked test');
  });

  it('an accept lists what it waived', () => {
    expect(policy(review({ rubricUnjudged: 1 })).waived).toEqual(['unjudged rubric item r1']);
    const runner = review({
      flags: ['runner_config_changed'],
      infraFlags: ['runner_config_changed'],
      attributionUnknown: true,
      reason: 'runner_config_changed (junit attribution unknown): vitest.config.ts',
    });
    const d = policy(runner);
    expect(d.waived).toEqual([
      'runner_config_changed (junit attribution unknown): vitest.config.ts',
    ]);
    expect(d.why).toContain('attribution is unknown');
    expect(policy(review({ rubricUnsettled: 2 })).waived).toEqual([
      '2 contested or unsettled rubric item(s)',
    ]);
  });

  it('a host-verified attempt is skipped even when it would pass; absent sandboxed is not a skip', () => {
    expect(policy(review({ sandboxed: false })).action).toBe('skip');
    expect(policy(review({ sandboxed: true })).action).toBe('accept');
    expect(policy(review()).action).toBe('accept');
  });

  it('autoLandable is exactly an accept', () => {
    expect(autoLandable(review({ rubricUnsettled: 2 }).verdict)).toBe(true);
    expect(autoLandable(review({ rubricUnjudged: 1 }).verdict)).toBe(true);
    expect(autoLandable(review({ rubricUnjudged: 1, scoreJudged: 0.5 }).verdict)).toBe(false);
    expect(autoLandable(review({ tampered: true, flags: ['test_infra_changed'] }).verdict)).toBe(
      false,
    );
    expect(autoLandable(review({ lockedTestsUnseen: true }).verdict)).toBe(false);
  });
});

describe('MissionGoalApprover: YOLO decides a goal in needs_review', () => {
  it('an accept records the policy, what it waived and via mission_yolo; nothing waits for the owner', async () => {
    const r = rig({ results: NOT_PARKED, reviewOf: () => review({ rubricUnsettled: 1 }) });
    const out = await r.run();
    expect(r.decided).toEqual([{ goalId: 'g1', kind: 'accept', note: expect.any(String) }]);
    expect(r.decisions[0]).toMatchObject({
      actor: 'mission:auto',
      verdict: 'allow',
      mode: 'yolo',
      tool: 'goal_review',
      via: 'mission_yolo',
      action: 'accept',
      policy: 'accept',
      waived: ['1 contested or unsettled rubric item(s)'],
      target: 'g1',
    });
    expect(String(r.decisions[0]?.reasoning)).toContain('contested rubric item r1');
    expect(out.review).toBeUndefined();
    expect(r.events).toEqual([]);
  });

  it('a retry sends the feedback as the reviewer note and records it', async () => {
    const r = rig({
      results: NOT_PARKED,
      reviewOf: () => review({ checksPassed: 1, checksFailed: 1, gaps: ['c2: exit 1'] }),
    });
    await r.run();
    expect(r.decided[0]).toMatchObject({ kind: 'retry' });
    expect(r.decided[0]?.note).toContain('c2: exit 1');
    expect(r.decisions[0]).toMatchObject({
      policy: 'retry_specific',
      feedback: r.decided[0]?.note,
    });
  });

  it('a tamper flag is rejected (never landed, never left for a person)', async () => {
    const r = rig({
      results: NOT_PARKED,
      reviewOf: () =>
        review({ flags: ['test_infra_changed'], tampered: true, reason: 'test_infra_changed: x' }),
    });
    const out = await r.run();
    expect(r.decided.map((d) => d.kind)).toEqual(['reject']);
    expect(r.decisions[0]).toMatchObject({ tool: 'goal_review', policy: 'reject_tamper' });
    expect(out.review).toBeUndefined();
  });

  it('a skip rejects the goal with tool item_skip, so the item is skipped, not retried', async () => {
    const r = rig({ results: NOT_PARKED, reviewOf: () => review({ flags: ['weak_spec'] }) });
    await r.run();
    expect(r.decided.map((d) => d.kind)).toEqual(['reject']);
    expect(r.decisions[0]).toMatchObject({
      tool: ITEM_SKIP_TOOL,
      policy: 'item_skip',
      target: 'g1',
    });
  });

  it('a failing attempt with no attempt left rejects the goal for an item retry, with the verdict gaps verbatim', async () => {
    const gaps = ['session-auth-suite: the junit report is missing'];
    const r = rig({
      results: NOT_PARKED,
      reviewOf: () => review({ score: 0.5, used: 3, max: 3, gaps }),
    });
    await r.run();
    expect(r.decided.map((d) => d.kind)).toEqual(['reject']);
    expect(r.decisions[0]).toMatchObject({
      action: 'reject',
      tool: 'goal_review',
      policy: 'item_retry',
      gaps,
    });
    expect(r.decisions[0]?.tool).not.toBe(ITEM_SKIP_TOOL);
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

  it('one decision per goal and attempt; a new attempt is decided again', async () => {
    let used = 1;
    const r = rig({
      results: NOT_PARKED,
      reviewOf: () => review({ score: 0, checksFailed: 1, used }),
    });
    await r.run();
    const again = await r.run();
    expect(r.decided).toHaveLength(1);
    expect(again.review).toBeUndefined();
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
    expect(out.review).toMatchObject({ goalId: 'g1', reason: 'contested rubric item r1' });
    expect(r.events.map((e) => e.payload.code)).toEqual(['goal_needs_review']);
  });

  it('a review with no verdict facts is only reported, never decided', async () => {
    const r = rig({ results: NOT_PARKED, reviewOf: () => ({ reason: 'x' }) });
    const out = await r.run();
    expect(r.decided).toEqual([]);
    expect(out.review).toMatchObject({ goalId: 'g1' });
  });
});
