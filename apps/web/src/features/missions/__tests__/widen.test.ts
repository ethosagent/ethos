import { describe, expect, it } from 'vitest';
import { widenRefusalDiff } from '../widen';

const DIFF = {
  widens: ['level 0 -> 1'],
  rows: [{ label: 'What it may do', before: 'Plans only', after: 'Opens pull requests' }],
  stillAsks: ['payment'],
};

describe('widenRefusalDiff', () => {
  it('reads the diff off a widening refusal', () => {
    const err = Object.assign(new Error('x'), {
      code: 'CONFLICT',
      data: { reason: 'widening_needs_confirmation', diff: DIFF },
    });
    expect(widenRefusalDiff(err)).toEqual(DIFF);
  });

  it('is null for any other error', () => {
    expect(widenRefusalDiff(new Error('x'))).toBeNull();
    expect(widenRefusalDiff({ data: { reason: 'charter_conflict' } })).toBeNull();
    expect(widenRefusalDiff(null)).toBeNull();
  });
});
