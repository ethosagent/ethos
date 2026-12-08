import type { BacklogItem } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { buildGoalBrief, CONTINUE_EARLIER_WORK } from '../act/goal-brief';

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
