import { describe, expect, it } from 'vitest';
import { activeSeconds, SandboxIntervalOverlapError } from '../cost';

describe('activeSeconds', () => {
  it('sums closed intervals', () => {
    expect(
      activeSeconds(
        [
          { startedAt: 0, endedAt: 10_000 },
          { startedAt: 20_000, endedAt: 25_000 },
        ],
        100_000,
      ),
    ).toBe(15);
  });

  it('counts an open interval up to now', () => {
    expect(
      activeSeconds(
        [
          { startedAt: 0, endedAt: 1_000 },
          { startedAt: 5_000, endedAt: null },
        ],
        8_000,
      ),
    ).toBe(4);
  });

  it('is order-independent', () => {
    expect(
      activeSeconds(
        [
          { startedAt: 20_000, endedAt: 25_000 },
          { startedAt: 0, endedAt: 10_000 },
        ],
        30_000,
      ),
    ).toBe(15);
  });

  it('overlapping intervals are impossible: the sum refuses them', () => {
    expect(() =>
      activeSeconds(
        [
          { startedAt: 0, endedAt: 10_000 },
          { startedAt: 5_000, endedAt: 12_000 },
        ],
        20_000,
      ),
    ).toThrow(SandboxIntervalOverlapError);
    expect(() =>
      activeSeconds(
        [
          { startedAt: 0, endedAt: null },
          { startedAt: 5_000, endedAt: 6_000 },
        ],
        20_000,
      ),
    ).toThrow(SandboxIntervalOverlapError);
  });
});
