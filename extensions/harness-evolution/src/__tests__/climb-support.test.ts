import { describe, expect, it } from 'vitest';
import { emptySummary, median } from '../climb-support';

describe('median', () => {
  it('is null for no values, the middle for odd, the mean of the middle two for even', () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('emptySummary', () => {
  it('starts as an error stop with nothing evaluated', () => {
    expect(emptySummary('sage', 7)).toMatchObject({
      personalityId: 'sage',
      seed: 7,
      stopReason: 'error',
      generations: [],
      heldout: null,
    });
  });
});
