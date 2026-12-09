// Plan missions Task 2.5a: `setBacklogState(id, state, decisionEventId?, goalId?)` links the goal
// that runs a backlog item. `backlog_items.goal_id` is UNIQUE, so two items never share a goal.

import { afterEach, describe, expect, it } from 'vitest';
import { SQLiteMissionStore } from '../index';
import { newMission } from './fixtures';

const item = (id: string) => ({
  id,
  missionId: 'm1',
  sourceKind: 'owner' as const,
  title: id,
  bodyMd: '',
  kind: 'code' as const,
  rank: 1,
});

describe('backlog goal link', () => {
  const stores: SQLiteMissionStore[] = [];
  afterEach(() => {
    for (const s of stores.splice(0)) s.close();
  });
  const open = () => {
    const s = new SQLiteMissionStore(':memory:');
    stores.push(s);
    s.insertMission(newMission('m1'));
    s.insertBacklogItem(item('a'));
    s.insertBacklogItem(item('b'));
    return s;
  };

  it('stores the goal id with the state and finds the item by it', () => {
    const s = open();
    const moved = s.setBacklogState('a', 'in_goal', undefined, 'g1');
    expect(moved).toMatchObject({ state: 'in_goal', goalId: 'g1' });
    expect(s.findBacklogByGoalId('g1')?.id).toBe('a');
  });

  it('keeps an earlier goal id when a later write names none', () => {
    const s = open();
    s.setBacklogState('a', 'in_goal', undefined, 'g1');
    expect(s.setBacklogState('a', 'done')?.goalId).toBe('g1');
  });

  it('refuses a second item with the same goal id (UNIQUE)', () => {
    const s = open();
    s.setBacklogState('a', 'in_goal', undefined, 'g1');
    expect(() => s.setBacklogState('b', 'in_goal', undefined, 'g1')).toThrow(/UNIQUE|constraint/i);
  });
});
