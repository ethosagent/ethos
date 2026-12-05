import { describe, expect, it } from 'vitest';
import { countsText, distinct, filterTasks, NO_FILTERS, type TaskRow } from '../task-filters';

const base = { suiteId: 's', sourceKind: 'authored' as const, outcomes: [] };
const rows: TaskRow[] = [
  {
    ...base,
    taskId: 'e/bugfix/a',
    split: 'train',
    category: 'bugfix',
    difficulty: 'easy',
    graderKind: 'command',
  },
  {
    ...base,
    taskId: 'e/refactor/b',
    split: 'train',
    category: 'refactor',
    difficulty: 'hard',
    graderKind: 'answer',
  },
  { ...base, taskId: 'e/bugfix/c', split: 'heldout', category: 'bugfix', difficulty: 'hard' },
];
const ids = (f: Partial<typeof NO_FILTERS>) =>
  filterTasks(rows, { ...NO_FILTERS, ...f }).map((r) => r.taskId);

describe('filterTasks', () => {
  it('no filters keeps every row', () => expect(ids({})).toHaveLength(3));
  it('split', () => expect(ids({ split: 'heldout' })).toEqual(['e/bugfix/c']));
  it('category', () => expect(ids({ category: 'bugfix' })).toEqual(['e/bugfix/a', 'e/bugfix/c']));
  it('difficulty', () =>
    expect(ids({ difficulty: 'hard' })).toEqual(['e/refactor/b', 'e/bugfix/c']));
  it('grader kind leaves train rows only', () =>
    expect(ids({ grader: 'answer' })).toEqual(['e/refactor/b']));
  it('search is a case-insensitive id substring', () =>
    expect(ids({ search: ' REFACTOR' })).toEqual(['e/refactor/b']));
  it('filters combine', () =>
    expect(ids({ category: 'bugfix', difficulty: 'hard' })).toEqual(['e/bugfix/c']));
});

describe('helpers', () => {
  it('counts read like `ethos eval suite list`', () =>
    expect(countsText({ train: 152, heldout: 58 })).toBe('152 train · 58 held-out'));
  it('distinct sorts and dedupes', () => expect(distinct(['b', 'a', 'b'])).toEqual(['a', 'b']));
});
