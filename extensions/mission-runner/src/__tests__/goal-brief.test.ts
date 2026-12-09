import type { BacklogItem, MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  buildGoalBrief,
  CONTINUE_EARLIER_WORK,
  REDRAFT_NOTES,
  redraftNoteOf,
} from '../act/goal-brief';

function item(over: Partial<BacklogItem> & Pick<BacklogItem, 'id' | 'rank'>): BacklogItem {
  return {
    missionId: 'm1',
    versionId: 'v0',
    milestoneId: null,
    sourceKind: 'plan',
    sourceRef: 'v0',
    title: `Title ${over.id}`,
    bodyMd: `Body ${over.id}.`,
    kind: 'code',
    state: 'adopted',
    decisionEventId: null,
    goalId: null,
    createdAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    ...over,
  };
}

const base = { missionTitle: 'auth-flow-local' };

describe('buildGoalBrief', () => {
  it('item 2 with item 1 done names item 1, the continue instruction and the body', () => {
    const one = item({
      id: 'i1',
      rank: 1,
      state: 'done',
      title: 'Start the strict TypeScript server',
      bodyMd: 'Builds the server. Run npm test. Check: server answers.',
    });
    const two = item({
      id: 'i2',
      rank: 2,
      state: 'in_goal',
      bodyMd: 'Builds on: item 1. Steps: ...',
    });
    const three = item({ id: 'i3', rank: 3 });
    const text = buildGoalBrief({
      ...base,
      outcome: 'Local auth',
      item: two,
      backlog: [three, two, one],
    });
    expect(text.startsWith('## Mission context')).toBe(true);
    expect(text).toContain('Mission: auth-flow-local');
    expect(text).toContain('Position: item 2 of 3');
    expect(text).toContain('1. Start the strict TypeScript server: Builds the server.');
    expect(text).toContain(CONTINUE_EARLIER_WORK);
    expect(text.endsWith('## Item\nBuilds on: item 1. Steps: ...')).toBe(true);
  });

  it('item 1 with nothing done makes no earlier-work claim and keeps the body', () => {
    const one = item({ id: 'i1', rank: 1, state: 'in_goal' });
    const two = item({ id: 'i2', rank: 2 });
    const text = buildGoalBrief({ ...base, item: one, backlog: [one, two] });
    expect(text).toContain('Position: item 1 of 2');
    expect(text).not.toContain('earlier work');
    expect(text).not.toContain('Done before this item');
    expect(text).toContain('Body i1.');
  });

  it('a lone non-plan item with nothing done is its body alone', () => {
    const o = item({ id: 'o1', rank: 1, sourceKind: 'owner', versionId: null, state: 'in_goal' });
    expect(buildGoalBrief({ ...base, item: o, backlog: [o] })).toBe('Body o1.');
  });

  it('skips failed, parked and later done items, and other versions', () => {
    const failed = item({ id: 'f', rank: 1, state: 'failed' });
    const later = item({ id: 'l', rank: 5, state: 'done' });
    const other = item({ id: 'x', rank: 1, state: 'done', versionId: 'v1' });
    const cur = item({ id: 'c', rank: 2, state: 'in_goal' });
    const text = buildGoalBrief({ ...base, item: cur, backlog: [failed, later, other, cur] });
    expect(text).not.toContain('Done before this item');
    expect(text).toContain('Position: item 2 of 3');
  });
});

describe('the redraft note (A2: YOLO rejected the last drafted checks)', () => {
  let seq = 0;
  const ev = (
    kind: MissionEvent['kind'],
    payload: Record<string, unknown>,
    refId: string | null = null,
  ): MissionEvent => ({
    id: `e${++seq}`,
    missionId: 'm1',
    traceId: 't',
    parentId: null,
    kind,
    actor: 'mission:auto',
    refStore: refId === null ? null : 'goals',
    refId,
    payloadJson: JSON.stringify(payload),
    redacted: false,
    at: `2026-12-09T00:00:0${seq % 10}.000Z`,
  });
  const created = (goalId: string, itemId = 'o1') =>
    ev('goal', { code: 'goal_created', item_id: itemId, goal_id: goalId });
  const redraft = (goalId: string, code: string) =>
    ev(
      'decision',
      { tool: 'goal_redraft', policy: 'checks_redraft', target: goalId },
      `goal-redraft:${goalId}:${code}`,
    );
  const o = item({ id: 'o1', rank: 1, sourceKind: 'owner', versionId: null, state: 'in_goal' });

  it('a weak_spec rejection tells the next goal what a strong check is', () => {
    const events = [created('g1'), redraft('g1', 'weak_spec'), created('g2')];
    const text = buildGoalBrief({ ...base, item: o, backlog: [o], events });
    expect(text).toBe(`## Checks\n${REDRAFT_NOTES.weak_spec}\n\n## Item\nBody o1.`);
    // Every way to be strong (checkStrength, extensions/goal-verifier/src/spec.ts), not just "a test check".
    for (const part of [
      'The last checks had no strong check',
      'baseline "fail_to_pass"',
      'at least one test file in lockFiles',
      'report "junit"',
      'stdout matcher',
      'expectStatus',
    ]) {
      expect(text).toContain(part);
    }
  });

  it('no_draft and lock_mismatch carry their own reason', () => {
    for (const code of ['no_draft', 'lock_mismatch']) {
      const note = redraftNoteOf(o, [created('g1'), redraft('g1', code)]);
      expect(note).toBe(REDRAFT_NOTES[code]);
    }
  });

  it('sits before the item inside the mission context', () => {
    const one = item({ id: 'i1', rank: 1, state: 'done' });
    const two = item({ id: 'i2', rank: 2, state: 'in_goal' });
    const events = [created('g9', 'i2'), redraft('g9', 'weak_spec')];
    const text = buildGoalBrief({ ...base, item: two, backlog: [one, two], events });
    expect(text.startsWith('## Mission context')).toBe(true);
    expect(text.endsWith(`## Checks\n${REDRAFT_NOTES.weak_spec}\n\n## Item\nBody i2.`)).toBe(true);
  });

  it('a newer decision on the item clears the note; another item is not affected', () => {
    const locked = ev('decision', { tool: 'goal_checks', target: 'g2' }, 'g2');
    expect(
      redraftNoteOf(o, [created('g1'), redraft('g1', 'weak_spec'), created('g2'), locked]),
    ).toBeUndefined();
    expect(redraftNoteOf(o, [created('gx', 'other'), redraft('gx', 'weak_spec')])).toBeUndefined();
  });
});

describe('the "Previous attempt" section (plan D1: the newest diagnosis of the item)', () => {
  const diagnosed = (payload: Record<string, unknown>): MissionEvent => ({
    id: `d${String(payload.goal_id)}`,
    missionId: 'm1',
    traceId: 't',
    parentId: null,
    kind: 'item_diagnosed',
    actor: 'mission:auto',
    refStore: 'missions',
    refId: `diagnose:o1:${String(payload.goal_id)}`,
    payloadJson: JSON.stringify({ item_id: 'o1', ethos_bug: false, counted: true, ...payload }),
    redacted: false,
    at: '2026-12-09T00:00:00.000Z',
  });
  const o = item({ id: 'o1', rank: 1, sourceKind: 'owner', versionId: null, state: 'in_goal' });
  const retry = diagnosed({
    goal_id: 'g1',
    cause: 'agent_code',
    rule: 'failing_checks',
    summary: 'its checks still failed when its attempts ran out',
    evidence_excerpt: 'streak test: expected 3, got 2',
    action: 'retry',
    fix: 'make the failing checks pass: streak test: expected 3, got 2',
  });

  it('says why the last goal failed, what to do and the evidence, before the item', () => {
    const text = buildGoalBrief({ ...base, item: o, backlog: [o], events: [retry] });
    expect(text).toBe(
      '## Previous attempt\nPrevious attempt failed because its checks still failed when its attempts ran out. Do: make the failing checks pass: streak test: expected 3, got 2. Evidence: streak test: expected 3, got 2\n\n## Item\nBody o1.',
    );
  });

  it('only a retry diagnosis writes it, and only for its own item', () => {
    const block = diagnosed({ goal_id: 'g2', rule: 'none', summary: 'x', action: 'block' });
    expect(buildGoalBrief({ ...base, item: o, backlog: [o], events: [retry, block] })).toBe(
      'Body o1.',
    );
    const other = item({ id: 'o2', rank: 2, sourceKind: 'owner', versionId: null });
    expect(buildGoalBrief({ ...base, item: other, backlog: [other], events: [retry] })).toBe(
      'Body o2.',
    );
  });
});
