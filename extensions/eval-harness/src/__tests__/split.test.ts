import { describe, expect, it } from 'vitest';
import { checkSplitLock, mergeSplitLock, splitOf } from '../suite/split';

describe('splitOf', () => {
  it('is deterministic', () => {
    const id = 'engineer/bugfix/date-parser';
    expect(splitOf(id)).toBe(splitOf(id));
    expect(splitOf(id)).toMatch(/^(train|heldout)$/);
  });

  it('assigns about 30% ± 3% of 10,000 synthetic ids to heldout', () => {
    let heldout = 0;
    for (let i = 0; i < 10_000; i++) {
      if (splitOf(`synth/cat/${i}`) === 'heldout') heldout++;
    }
    const pct = heldout / 10_000;
    expect(pct).toBeGreaterThanOrEqual(0.27);
    expect(pct).toBeLessThanOrEqual(0.33);
  });
});

describe('mergeSplitLock', () => {
  it('does not rewrite an existing entry', () => {
    const lock = { 'task/a': 'train' as const };
    const merged = mergeSplitLock(['task/a', 'task/b'], lock);
    expect(merged['task/a']).toBe('train');
    expect(merged['task/b']).toBe(splitOf('task/b'));
  });
});

describe('checkSplitLock', () => {
  it('reports task removed when a lock key has no task', () => {
    const errors = checkSplitLock([], { 'retired/task': 'train' });
    expect(errors.some((e) => e.includes('task removed: retire it by id, never reuse'))).toBe(
      true,
    );
  });
});