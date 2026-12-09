// P7: a condition that stops a mission is written once as a `blocked` event, cleared when it is gone.
// Enforcer of "one blocked event per code": `noteBlocked` (tell/blocked.ts), the only writer, driven
// by `BlockedTracker.observe` once per tick. Pinned here, one case per code, plus the dedupe and the clear.

import type { MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  BLOCKED_CODES,
  type BlockedFacts,
  BlockedTracker,
  blockedCopy,
  noteBlocked,
  openBlockedOf,
} from '../tell/blocked';
import { briefPort, CHARTER, goalPort, hostSetup } from './bridge-fixtures';

function rig(over: { spent?: number; held?: number; v0State?: string } = {}) {
  const h = hostSetup({
    level: 1,
    mode: 'yolo',
    briefs: briefPort([]).port,
    goals: goalPort().port,
  });
  const store = {
    ...h.view,
    ...(over.spent !== undefined
      ? { spentToday: () => ({ spentUsd: over.spent as number, heldUsd: over.held ?? 0 }) }
      : {}),
    ...(over.v0State !== undefined
      ? {
          listVersions: () =>
            [{ ordinal: 0, versionId: 'v0', state: over.v0State }] as unknown as ReturnType<
              typeof h.view.listVersions
            >,
        }
      : {}),
  };
  const tracker = new BlockedTracker({ store, audit: h.audit });
  const observe = (facts: BlockedFacts = {}) => tracker.observe(h.mission(), CHARTER, facts);
  const events = (): Array<{ e: MissionEvent; p: Record<string, unknown> }> =>
    h.store
      .listEvents('m1')
      .filter((e) => e.kind === 'blocked')
      .map((e) => ({ e, p: JSON.parse(e.payloadJson) as Record<string, unknown> }));
  const opened = () => events().filter((x) => x.p.cleared === false);
  return { h, tracker, observe, events, opened };
}

/** A fresh mission has one backlog item, so no_item_source and no_progress stay quiet unless asked. */
function withItem(r: ReturnType<typeof rig>) {
  r.h.store.insertBacklogItem({
    id: 'i1',
    missionId: 'm1',
    sourceKind: 'owner',
    title: 'i1',
    bodyMd: '',
    kind: 'other',
    rank: 1,
  });
}

describe('blocked events: one case per code', () => {
  it('posture_unknown: a refused posture check', () => {
    const r = rig();
    r.tracker.refused(r.h.mission(), 'posture_unknown');
    r.tracker.refused(r.h.mission(), 'posture_unchecked');
    expect(r.opened().map((x) => x.p.code)).toEqual(['posture_unknown']);
  });

  it('all_items_parked: a plan item ended failed, parked or rejected', () => {
    const r = rig();
    withItem(r);
    r.observe({ achieve: { blocked: 'item_not_done' } });
    expect(r.opened().map((x) => x.p.code)).toEqual(['all_items_parked']);
  });

  it('all_items_parked under YOLO names what ended and is a stop, never "edit the mission file"', () => {
    const r = rig();
    withItem(r);
    r.observe({
      achieve: {
        blocked: 'item_not_done',
        dead: [
          {
            title: 'Fix CI',
            state: 'rejected',
            reason: 'out_of_grant: github:acme/x: out_of_grant',
          },
          { title: 'Sessions', state: 'failed' },
        ],
      },
    });
    const [open] = r.opened();
    expect(open?.p.sentence).toBe(
      'This version cannot finish: nothing else in it is still running, and "Fix CI" was turned down because it would reach github:acme/x, which the mission is not allowed to touch; "Sessions" failed.',
    );
    expect(String(open?.p.fix)).toContain("a stop at the mission's limits");
    expect(String(open?.p.fix)).not.toContain('done_when');
    expect(String(open?.p.fix)).not.toContain('grant');
  });

  it.each(['not_verified', 'verifier_error', 'no_verifier'])(
    'verifier_unverifiable: the version check answered %s',
    (code) => {
      const r = rig();
      withItem(r);
      r.observe({ achieve: { blocked: code } });
      expect(r.opened().map((x) => x.p.code)).toEqual(['verifier_unverifiable']);
    },
  );

  it('goal_awaiting_approval: a goal check waits for a person', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true }, yolo: false });
    expect(r.opened().map((x) => x.p.code)).toEqual(['goal_awaiting_approval']);
    expect(r.opened()[0]?.p.fix).toContain(
      'ethos goals approve <goal id> --rev <n> --sha <prefix>',
    );
  });

  // Audit finding 10: under YOLO the approver locks or redrafts the checks itself (`checks_redraft`), so the
  // reason says what the mission does and asks the owner for nothing.
  it.each([
    [{ awaiting: true }, 'goal_awaiting_approval'],
    [{ awaiting: true, noChecks: true }, 'goal_no_checks'],
    [{ awaiting: true, unlockable: true }, 'goal_checks_unlockable'],
  ])('under YOLO %s opens %s with no owner command', (goal, code) => {
    const r = rig();
    withItem(r);
    r.observe({ goal, yolo: true });
    const open = r.opened();
    expect(open.map((x) => x.p.code)).toEqual([code]);
    expect(open[0]?.p.fix).toMatch(/^Nothing to do/);
    expect(open[0]?.p.fix).not.toMatch(/approve|reject|draft/);
  });

  it('a goal with no checks and another awaiting for another reason opens both codes', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true, noChecks: true, others: true } });
    expect(r.opened().map((x) => x.p.code)).toEqual(['goal_awaiting_approval', 'goal_no_checks']);
  });

  it('goal_no_checks: a goal parked with nothing drafted names the command that drafts them', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true, noChecks: true }, yolo: false });
    const open = r.opened();
    expect(open.map((x) => x.p.code)).toEqual(['goal_no_checks']);
    expect(open[0]?.p.sentence).toMatch(/no checks/i);
    expect(open[0]?.p.fix).toContain('ethos goals checks draft');
    expect(open[0]?.p.fix).toContain('ethos goals checks <goal id>');
    expect(open[0]?.p.fix).toContain('ethos goals approve <goal id> --rev <n> --sha <prefix>');
    r.observe({ goal: { awaiting: false, noChecks: false } });
    expect(r.events().map((x) => [x.p.code, x.p.cleared])).toEqual([
      ['goal_no_checks', false],
      ['goal_no_checks', true],
    ]);
  });

  it('goal_checks_unlockable: replaces the approve-them reason and says to reject the checks so the goal drafts them again', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true, unlockable: true }, yolo: false });
    const open = r.opened();
    expect(open.map((x) => x.p.code)).toEqual(['goal_checks_unlockable']);
    expect(open[0]?.p.sentence).toMatch(/cannot be locked/i);
    expect(open[0]?.p.fix).toContain('ethos goals reject <goal id>');
    expect(open[0]?.p.fix).toMatch(/draft/i);
    expect(open[0]?.p.fix).not.toContain('ethos goals approve');
    r.observe({ goal: { awaiting: false } });
    expect(r.events().map((x) => [x.p.code, x.p.cleared])).toEqual([
      ['goal_checks_unlockable', false],
      ['goal_checks_unlockable', true],
    ]);
  });

  it('an unlockable goal beside one awaiting for another reason opens both codes', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true, unlockable: true, others: true } });
    expect(r.opened().map((x) => x.p.code)).toEqual([
      'goal_awaiting_approval',
      'goal_checks_unlockable',
    ]);
  });

  it('goal_needs_review: opens on the first tick, names the goal, quotes the reason and the real command', () => {
    const r = rig();
    withItem(r);
    const reason = `  lock_violation: ${'x'.repeat(400)}  `;
    r.observe({ goal: { awaiting: false, review: { goalId: 'g_42', reason } } });
    const open = r.opened();
    expect(open.map((x) => x.p.code)).toEqual(['goal_needs_review']);
    const sentence = String(open[0]?.p.sentence);
    expect(sentence).toContain('g_42');
    expect(sentence).toContain('"lock_violation: ');
    expect(sentence.length).toBeLessThan(400);
    expect(open[0]?.p.fix).toContain('ethos goals review g_42 retry|accept|reject');
    // Still held: no second event. Gone: cleared.
    r.observe({ goal: { awaiting: false, review: { goalId: 'g_42', reason } } });
    r.observe({ goal: { awaiting: false } });
    expect(r.events().map((x) => [x.p.code, x.p.cleared])).toEqual([
      ['goal_needs_review', false],
      ['goal_needs_review', true],
    ]);
  });

  it.each([
    ['needs_person_accept', /still in review/, 'ethos goals review g_7 accept', 'Goals page'],
    ['yolo_off', /permission is off/, 'allowYolo', 'allowYolo'],
    [
      'no_checked_commit',
      /without a checked, verified commit/,
      'mission/g_7',
      'ethos goals review',
    ],
  ] as const)(
    'land_blocked (%s): shown at once, with its fix, ended when it clears',
    (code, say, fix, more) => {
      const r = rig();
      withItem(r);
      r.observe({ land: { ciNotGreen: false, blocked: { goalId: 'g_7', code } } });
      const open = r.opened();
      expect(open.map((x) => x.p.code)).toEqual(['land_blocked']);
      expect(String(open[0]?.p.sentence)).toMatch(say);
      expect(String(open[0]?.p.sentence)).toContain('g_7');
      expect(String(open[0]?.p.fix)).toContain(fix);
      expect(String(open[0]?.p.fix)).toContain(more);
      // `retryFailedItem` refuses a done item: that fix is never offered.
      expect(String(open[0]?.p.fix)).not.toMatch(/retry/);
      r.observe({ land: { ciNotGreen: false } });
      expect(r.events().map((x) => [x.p.code, x.p.cleared])).toEqual([
        ['land_blocked', false],
        ['land_blocked', true],
      ]);
    },
  );

  it('ci_not_green_repeated: only on the third tick in a row', () => {
    const r = rig();
    withItem(r);
    r.observe({ land: { ciNotGreen: true } });
    r.observe({ land: { ciNotGreen: true } });
    expect(r.opened()).toEqual([]);
    r.observe({ land: { ciNotGreen: true } });
    expect(r.opened().map((x) => x.p.code)).toEqual(['ci_not_green_repeated']);
  });

  it('ci_not_green_repeated: a green tick resets the count', () => {
    const r = rig();
    withItem(r);
    r.observe({ land: { ciNotGreen: true } });
    r.observe({ land: { ciNotGreen: true } });
    r.observe({ land: { ciNotGreen: false } });
    r.observe({ land: { ciNotGreen: true } });
    expect(r.opened()).toEqual([]);
  });

  it('budget_exhausted: today spend has reached the day cap', () => {
    const r = rig({ spent: 10 });
    withItem(r);
    r.observe();
    expect(r.opened().map((x) => x.p.code)).toEqual(['budget_exhausted']);
  });

  it.each([
    [2, 8, false],
    [9.5, 0, true],
  ])(
    'budget_exhausted counts spend, not a running goal hold: $%s spent, $%s held -> %s (finding 5)',
    (spent, held, open) => {
      const r = rig({ spent, held });
      withItem(r);
      r.observe();
      expect(r.opened().some((x) => x.p.code === 'budget_exhausted')).toBe(open);
    },
  );

  it('goal_budget_refused: a day-cap refusal opens at once with the numbers and the fix, a started goal clears it', () => {
    const r = rig();
    withItem(r);
    r.observe({ budget: { refused: { code: 'day_cap', usd: 1, capUsd: 10, usedUsd: 9.4 } } });
    const open = r.opened();
    expect(open.map((x) => x.p.code)).toEqual(['goal_budget_refused']);
    expect(open[0]?.p.sentence).toBe(
      "No goal can start today: the next goal needs at least $1, and only $0.6 of today's $10 is left.",
    );
    expect(open[0]?.p.fix).toBe(
      'Nothing to do: goals start again on their own when the day limit resets (00:00 UTC). To start sooner, raise `grant.spend.usd_per_day` in the mission file (owner only).',
    );
    const status = openBlockedOf(r.h.store.listEvents('m1'));
    expect(status?.code).toBe('goal_budget_refused');
    // The same refusal on the next tick is the same row.
    r.observe({ budget: { refused: { code: 'day_cap', usd: 1, capUsd: 10, usedUsd: 9.4 } } });
    expect(r.events()).toHaveLength(1);
    // A tick that started a goal ends it.
    r.observe({ budget: {} });
    expect(r.events().map((x) => [x.p.code, x.p.cleared])).toEqual([
      ['goal_budget_refused', false],
      ['goal_budget_refused', true],
    ]);
    expect(openBlockedOf(r.h.store.listEvents('m1'))).toBeUndefined();
  });

  it('goal_budget_refused: names the machine ceiling only when it is the binding limit', () => {
    const r = rig();
    withItem(r);
    r.observe({ budget: { refused: { code: 'day_cap', usd: 10, capUsd: 6, usedUsd: 0 } } });
    expect(r.opened()[0]?.p.fix).toContain('ethos missions settings set maxUsdPerDay <n>');
  });

  it.each([
    ['total_cap', 'usd_total'],
    ['one_off_cap', 'one_off_max_usd'],
    ['global_day_cap', 'maxUsdPerDay'],
    ['no_global_ceiling', 'maxUsdPerDay'],
  ] as const)('goal_budget_refused: a %s refusal names %s in the fix', (code, key) => {
    const r = rig();
    withItem(r);
    r.observe({ budget: { refused: { code, usd: 10, capUsd: 20, usedUsd: 15 } } });
    expect(r.opened().map((x) => x.p.code)).toEqual(['goal_budget_refused']);
    expect(r.opened()[0]?.p.fix).toContain(key);
  });

  it('v0_unlocked: the first version is still not locked on the second tick', () => {
    const r = rig({ v0State: 'scoped' });
    withItem(r);
    r.observe();
    expect(r.opened()).toEqual([]);
    r.observe();
    expect(r.opened().map((x) => x.p.code)).toEqual(['v0_unlocked']);
  });

  it('no_item_source: nothing to work on for two ticks', () => {
    const r = rig();
    r.observe();
    expect(r.opened()).toEqual([]);
    r.observe();
    expect(r.opened().map((x) => x.p.code)).toEqual(['no_item_source']);
  });

  it('no_progress: six ticks with no new event other than report and fyi', () => {
    const r = rig();
    withItem(r);
    r.observe();
    for (let i = 0; i < 5; i++) r.observe();
    expect(r.opened()).toEqual([]);
    r.observe();
    expect(r.opened().map((x) => x.p.code)).toEqual(['no_progress']);
  });

  it('no_progress: a report or fyi does not count as progress', () => {
    const r = rig();
    withItem(r);
    r.observe();
    for (let i = 0; i < 5; i++) {
      r.h.audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: { n: i } });
      r.observe();
    }
    r.h.audit.append({ missionId: 'm1', kind: 'report', actor: 'system', payload: {} });
    r.observe();
    expect(r.opened().map((x) => x.p.code)).toEqual(['no_progress']);
  });

  it('no_progress: a real event resets the count and clears an open one', () => {
    const r = rig();
    withItem(r);
    for (let i = 0; i < 7; i++) r.observe();
    expect(r.opened().map((x) => x.p.code)).toEqual(['no_progress']);
    r.h.audit.append({ missionId: 'm1', kind: 'action', actor: 'system', payload: { title: 'x' } });
    r.observe();
    expect(r.events().map((x) => [x.p.code, x.p.cleared])).toEqual([
      ['no_progress', false],
      ['no_progress', true],
    ]);
  });
});

describe('blocked events: dedupe and clear', () => {
  it('a condition that holds for many ticks writes one event, not one per tick', () => {
    const r = rig();
    withItem(r);
    for (let i = 0; i < 5; i++) r.observe({ goal: { awaiting: true } });
    expect(r.events()).toHaveLength(1);
  });

  it('is cleared once when the condition is gone, and not again', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true } });
    r.observe({ goal: { awaiting: false } });
    r.observe({ goal: { awaiting: false } });
    expect(r.events().map((x) => [x.p.code, x.p.cleared])).toEqual([
      ['goal_awaiting_approval', false],
      ['goal_awaiting_approval', true],
    ]);
  });

  it('opens again when the condition comes back after a clear', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true } });
    r.observe({ goal: { awaiting: false } });
    r.observe({ goal: { awaiting: true } });
    expect(r.opened()).toHaveLength(2);
  });

  it('a second code opens beside the first (one open per code)', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true }, achieve: { blocked: 'item_not_done' } });
    expect(
      r
        .opened()
        .map((x) => x.p.code)
        .sort(),
    ).toEqual(['all_items_parked', 'goal_awaiting_approval']);
  });

  it('openBlockedOf reads the newest open one and none after it clears', () => {
    const r = rig();
    withItem(r);
    r.observe({ goal: { awaiting: true } });
    const open = openBlockedOf(r.h.store.listEvents('m1'));
    expect(open?.code).toBe('goal_awaiting_approval');
    r.observe({ goal: { awaiting: false } });
    expect(openBlockedOf(r.h.store.listEvents('m1'))).toBeUndefined();
  });
});

describe('blocked copy', () => {
  const INTERNAL = /\b(port|ports|tick|ticks|posture|sha|yolo|ledger|premortem)\b/i;

  it.each(BLOCKED_CODES)('%s: plain sentence and a fix that names a command or key', (code) => {
    const r = rig();
    noteBlocked({ store: r.h.view, audit: r.h.audit }, r.h.mission(), code);
    const p = r.opened().find((x) => x.p.code === code)?.p;
    expect(typeof p?.sentence).toBe('string');
    expect(typeof p?.fix).toBe('string');
    // A command or flag in backticks (`--sha`) is a literal the person types, not an internal word.
    expect(`${p?.sentence} ${p?.fix}`.replace(/`[^`]*`/g, '')).not.toMatch(INTERNAL);
    // `waiting_earlier_item` names a place (the Goals page), not a command: its fix is the owner's wording.
    // `plan_pending` needs nothing from the owner: its fix says so.
    const named =
      code === 'waiting_earlier_item'
        ? /Goals page/
        : code === 'plan_pending'
          ? /^Nothing to do/
          : /`[^`]+`/;
    expect(p?.fix).toMatch(named);
  });
});

describe('diagnosis copy (plan D1)', () => {
  it('ethos_bug_suspected: the loud sentence with the goal link and evidence, and the report-then-retry fix', () => {
    const copy = blockedCopy(
      'ethos_bug_suspected',
      'm1',
      undefined,
      'the runner lost its mission\ng_30ef\nthis goal is a mission goal but no mission resolves\np1',
    );
    expect(copy.sentence).toBe(
      'This looks like an Ethos bug: the runner lost its mission. Goal: /goals/g_30ef. Evidence: this goal is a mission goal but no mission resolves. Report it, then Retry.',
    );
    expect(copy.fix).toBe(
      'file the evidence; Retry item when fixed (`ethos missions idea m1 p1 retry`).',
    );
  });

  it('diagnosis_blocked names the fix and the retry command', () => {
    const copy = blockedCopy(
      'diagnosis_blocked',
      'm1',
      undefined,
      'p1\nStreak counter\nthe goal could not reach the network\ng1\nENOTFOUND registry.npmjs.org\nallow the host, then Retry',
    );
    expect(copy.sentence).toBe(
      'Streak counter stopped because the goal could not reach the network. Goal: /goals/g1. Evidence: ENOTFOUND registry.npmjs.org.',
    );
    expect(copy.fix).toBe('Allow the host, then Retry: `ethos missions idea m1 p1 retry`.');
  });

  it('land_blocked yolo_off points at the Land / Leave question', () => {
    const copy = blockedCopy('land_blocked', 'm1', undefined, 'yolo_off\ng1');
    expect(copy.fix).toContain('Answer "Land" to the mission\'s question about this goal');
    expect(copy.fix).toContain('"Leave"');
    expect(copy.fix).toContain('`ethos missions questions`');
  });
});
