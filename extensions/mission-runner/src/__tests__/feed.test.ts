import type { BacklogItem, MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { missionFeedOf, nowLineOf } from '../tell/feed';
import { missionLiveOf } from '../tell/live';

// Plan B1: which event kinds the mission feed keeps and drops, spend folded into 50/80/100 % lines,
// the now line's order, and the live view's digest.

let seq = 0;
const ev = (
  kind: MissionEvent['kind'],
  payload: unknown,
  over: Partial<MissionEvent> = {},
): MissionEvent => {
  seq += 1;
  return {
    id: `e${seq}`,
    missionId: 'm1',
    traceId: 't',
    parentId: null,
    kind,
    actor: 'system',
    refStore: null,
    refId: null,
    payloadJson: JSON.stringify(payload),
    redacted: false,
    at: `2026-12-09T00:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq % 60).padStart(2, '0')}.000Z`,
    ...over,
  };
};

const items = new Map([['plan-a', { n: 1, title: 'Auth API' }]]);

describe('missionFeedOf', () => {
  it('keeps mission-level kinds and drops goal internals and noise', () => {
    const events = [
      ev('goal', { code: 'goal_created', item_id: 'plan-a', goal_id: 'g1', title: 'Auth API' }),
      ev('tool_call', { tool: 'terminal' }),
      ev('attempt', { n: 1 }),
      ev('action', { phase: 'intent', title: 'git_push main' }),
      ev('action', { phase: 'done', title: 'git_push main' }),
      ev(
        'decision',
        {
          tool: 'goal_review',
          via: 'mission_yolo',
          policy: 'accept_passed',
          reasoning: 'accepted the review of goal g1',
        },
        { actor: 'mission:auto' },
      ),
      ev('blocked', {
        code: 'item_failed',
        cleared: false,
        sentence: 'Item failed.',
        fix: 'Retry it.',
      }),
      ev('blocked', { code: 'item_failed', cleared: true }),
      ev('version_achieved', { version_id: 'v1', level: 'verified', skipped: ['plan-b'] }),
      ev('item_diagnosed', {
        item_id: 'plan-a',
        goal_id: 'g1',
        summary: 'stream error',
        ethos_bug: true,
      }),
      ev('fyi', { code: 'item_skipped', backlog_item_id: 'plan-a', reason: 'three runs failed' }),
      ev('fyi', { code: 'budget_reserved', usd: 1 }),
      ev('wakeup', { eventRef: 'git:ci_failed:abcdef1234567890', source: 'event' }),
      ev('goal', {
        code: 'goal_ended',
        item_id: 'plan-a',
        goal_id: 'g1',
        status: 'completed',
        item_state: 'done',
      }),
    ];
    const feed = missionFeedOf({ events, items });
    expect(feed.map((r) => r.category)).toEqual([
      'work',
      'landing',
      'decision',
      'blocked',
      'blocked',
      'version',
      'blocked',
      'blocked',
      'landing',
      'work',
    ]);
    expect(feed[0]?.sentence).toBe("Item 1 'Auth API' started: goal g1.");
    expect(feed[1]?.sentence).toBe('Done: git_push main.');
    expect(feed[2]?.sentence).toContain('(YOLO rule accept_passed)');
    expect(feed[5]?.sentence).toBe('Version v1 achieved (verified), 1 skipped item.');
    expect(feed[6]).toMatchObject({ tone: 'error', itemId: 'plan-a', goalId: 'g1' });
    expect(feed[6]?.sentence).toContain('Suspected Ethos bug');
    expect(feed[7]?.sentence).toBe("Item 1 'Auth API' skipped: three runs failed.");
    expect(feed[8]?.sentence).toBe('CI: ci failed on abcdef123456.');
    expect(feed[9]).toMatchObject({ tone: 'success' });
  });

  it("shows a failed goal's moved leftovers as a work line (finding 13)", () => {
    const events = [
      ev('fyi', {
        code: 'workspace_leftovers_moved',
        title: 'moved 2 leftover files from failed goal g-x to /s/missions/m1/stranded/g-x-1',
        goal_id: 'g-x',
      }),
    ];
    expect(missionFeedOf({ events, items })[0]).toMatchObject({
      category: 'work',
      goalId: 'g-x',
      sentence:
        'The mission moved 2 leftover files from failed goal g-x to /s/missions/m1/stranded/g-x-1.',
    });
  });

  it('shows a rejected plan as a sentence with its reason, and the now line reads the blocked reason', () => {
    const events = [
      ev('fyi', {
        code: 'plan_attempt',
        plan_attempt: 'sha',
        outcome: 'unparseable',
        version_id: 'v1',
        reason: 'items.0.check: too big',
      }),
      ev('blocked', {
        code: 'plan_pending',
        cleared: false,
        sentence:
          'Planning v1: attempt 1 of 3 was rejected (items.0.check: too big); trying again.',
        fix: 'Nothing to do.',
      }),
    ];
    const feed = missionFeedOf({ events, items });
    expect(feed[0]).toMatchObject({
      category: 'work',
      sentence: 'The plan for v1 was rejected: items.0.check: too big.',
    });
    expect(nowLineOf([], feed, 'active').sentence).toContain('Planning v1: attempt 1 of 3');
  });

  it('folds spend into one line per milestone of the total cap', () => {
    const spend = (usd: number) => ev('fyi', { code: 'budget_spent', spentUsd: usd });
    const events = [spend(2), spend(3), spend(1), spend(2), spend(1), spend(1), spend(5)];
    const feed = missionFeedOf({ events, items, caps: { dayUsd: 100, totalUsd: 10 } });
    expect(feed.map((r) => r.sentence)).toEqual([
      'Spend reached 50% of the total cap: $5.00 of $10.00.',
      'Spend reached 80% of the total cap: $8.00 of $10.00.',
      'Spend reached 100% of the total cap: $10.00 of $10.00.',
    ]);
    expect(feed.map((r) => r.tone)).toEqual(['neutral', 'warning', 'error']);
  });

  it('without a total cap folds per UTC day, and a jump past two milestones writes the higher one', () => {
    const a = ev('fyi', { code: 'budget_spent', spentUsd: 9 }, { at: '2026-12-08T10:00:00.000Z' });
    const b = ev('fyi', { code: 'budget_spent', spentUsd: 6 }, { at: '2026-12-09T10:00:00.000Z' });
    const feed = missionFeedOf({ events: [a, b], items, caps: { dayUsd: 10 } });
    expect(feed.map((r) => r.sentence)).toEqual([
      'Spend reached 80% of the daily (2026-12-08) cap: $9.00 of $10.00.',
      'Spend reached 50% of the daily (2026-12-09) cap: $6.00 of $10.00.',
    ]);
  });

  it('no cap, no budget lines', () => {
    const feed = missionFeedOf({
      events: [ev('fyi', { code: 'budget_spent', spentUsd: 9 })],
      items,
    });
    expect(feed).toEqual([]);
  });
});

describe('nowLineOf', () => {
  const row = {
    id: 'r',
    at: 'x',
    category: 'work' as const,
    tone: 'neutral' as const,
    sentence: 'Newest.',
  };

  it('an Ethos-bug item first, loudly', () => {
    const now = nowLineOf(
      [
        { n: 1, title: 'A', phase: 'running', attempt: 2 },
        { n: 2, title: 'B', phase: 'blocked', ethosBug: true, reason: 'suspected Ethos bug: x' },
      ],
      [row],
      'active',
    );
    expect(now).toEqual({
      sentence: "Item 2 'B': blocked (suspected Ethos bug: x)",
      tone: 'error',
      phase: 'blocked',
    });
  });

  it('else the first item in an active phase', () => {
    const now = nowLineOf(
      [
        { n: 1, title: 'A', phase: 'done' },
        { n: 2, title: 'Auth API', phase: 'running', attempt: 2 },
      ],
      [row],
      'active',
    );
    expect(now.sentence).toBe("Item 2 'Auth API': running, attempt 2");
  });

  it('else the newest feed sentence, else the state sentence', () => {
    expect(nowLineOf([], [row], 'active').sentence).toBe('Newest.');
    expect(nowLineOf([], [], 'paused').sentence).toBe('The mission is paused.');
  });
});

describe('missionLiveOf', () => {
  const backlog = (over: Partial<BacklogItem>): BacklogItem => ({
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
    createdAt: 'x',
    updatedAt: 'x',
    ...over,
  });

  it('numbers work items, skips proposed ideas, and the digest moves only with what is shown', () => {
    const input = {
      mission: { id: 'm1', state: 'active' as const },
      backlog: [backlog({}), backlog({ id: 'idea-1', state: 'proposed', goalId: null })],
      events: [],
      goalOf: () => ({
        goal: { status: 'running' as const },
        last: { eventType: 'attempt_start' as const, payload: { attemptN: 1 } },
      }),
    };
    const a = missionLiveOf(input);
    expect(a.items.map((i) => [i.n, i.id, i.phase, i.label, i.role])).toEqual([
      [1, 'plan-a', 'running', 'Running', 'work'],
    ]);
    expect(a.now.sentence).toBe("Item 1 'Auth API': running, attempt 1");
    expect(missionLiveOf(input).digest).toBe(a.digest);
    const b = missionLiveOf({
      ...input,
      goalOf: () => ({
        goal: { status: 'running' as const },
        last: { eventType: 'verify_start' as const, payload: { attemptN: 1 } },
      }),
    });
    expect(b.digest).not.toBe(a.digest);
  });
});
