import { describe, expect, it } from 'vitest';
import { comparePicks } from '../compare-picks';

// G1a minor 4: a trend refetch keeps the operator's Compare picks while both
// runs are still listed; only a pick that left the list resets to the default
// (the newest run against the one before it).

const runs = (...ids: string[]) => ids.map((runId) => ({ runId }));

describe('comparePicks', () => {
  it('defaults to the newest run against the one before it', () => {
    expect(comparePicks(runs('n3', 'n2', 'n1'), {})).toEqual({ runA: 'n2', runB: 'n3' });
  });

  it('keeps both picks while they are still in the runs', () => {
    const picks = { runA: 'n1', runB: 'n2' };
    expect(comparePicks(runs('n4', 'n3', 'n2', 'n1'), picks)).toBe(picks);
  });

  it('resets to the default when a pick is no longer in the runs', () => {
    expect(comparePicks(runs('n4', 'n3', 'n2'), { runA: 'n1', runB: 'n2' })).toEqual({
      runA: 'n3',
      runB: 'n4',
    });
  });

  it('with fewer than two runs leaves the missing side undefined', () => {
    expect(comparePicks(runs('n1'), {})).toEqual({ runA: undefined, runB: 'n1' });
    expect(comparePicks([], {})).toEqual({ runA: undefined, runB: undefined });
  });
});
