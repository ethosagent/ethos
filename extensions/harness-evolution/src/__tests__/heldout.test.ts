import { describe, expect, it } from 'vitest';
import {
  type HeldoutEval,
  heldoutAllowance,
  NON_FINITE,
  UNVERIFIED_NOTE,
  unverifiedHint,
  wins,
} from '../heldout';

const CFG = { minDelta: 0.03, minVerifiedShare: 0, maxCostRatio: 1.25 };

function ev(
  over: Partial<HeldoutEval> & { passed?: boolean[]; flags?: string[][] } = {},
): HeldoutEval {
  const n = over.n ?? 10;
  const passed = over.passed ?? Array.from({ length: n }, () => true);
  return {
    n,
    meanScore: 0.5,
    passes: passed.filter(Boolean).length,
    costUsd: 1,
    verifiedShare: 1,
    scores: passed.map((p, i) => ({ taskId: `h${i}`, passed: p, flags: over.flags?.[i] ?? [] })),
    ...over,
  };
}

describe('wins (D12)', () => {
  const live = ev({ meanScore: 0.5 });

  it('wins when every clause holds', () => {
    const r = wins(ev({ meanScore: 0.6 }), live, CFG);
    expect(r).toEqual({ wins: true, reasons: [], notes: [] });
  });

  it('clause 1: n >= 10', () => {
    const r = wins(ev({ n: 9, meanScore: 0.9 }), ev({ n: 9 }), CFG);
    expect(r.wins).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/n 9 < 10/);
    expect(wins(ev({ n: 0, meanScore: 0.9 }), ev({ n: 0 }), CFG).reasons).toContain(
      'no held-out tasks ran',
    );
  });

  it('clause 2: delta >= minDelta', () => {
    expect(wins(ev({ meanScore: 0.52 }), live, CFG).reasons.join(' ')).toMatch(
      /delta 0.020 < minDelta 0.03/,
    );
    expect(wins(ev({ meanScore: 0.53 }), live, CFG).wins).toBe(true);
  });

  it('clause 3: regressions <= max(1, floor(0.1 n))', () => {
    const base = ev({ meanScore: 0.5 });
    const one = ev({ meanScore: 0.6, passed: [false, ...Array(9).fill(true)] });
    expect(wins(one, base, CFG).wins).toBe(true);
    const two = ev({ meanScore: 0.6, passed: [false, false, ...Array(8).fill(true)] });
    expect(wins(two, base, CFG).reasons.join(' ')).toMatch(/regressions 2 > 1/);
    const big = (k: number) =>
      ev({ n: 20, meanScore: 0.6, passed: [...Array(k).fill(false), ...Array(20 - k).fill(true)] });
    expect(wins(big(2), ev({ n: 20 }), CFG).wins).toBe(true);
    expect(wins(big(3), ev({ n: 20 }), CFG).wins).toBe(false);
  });

  it('clause 4: verified share', () => {
    const cfg = { ...CFG, minVerifiedShare: 0.7 };
    expect(wins(ev({ meanScore: 0.6, verifiedShare: 0.5 }), live, cfg).reasons.join(' ')).toMatch(
      /verified share 0.50 < 0.7/,
    );
    expect(wins(ev({ meanScore: 0.6, verifiedShare: 0.7 }), live, cfg).wins).toBe(true);
  });

  it('minVerifiedShare 0.7 with no verifier never wins, with reason unverified', () => {
    const r = wins(ev({ meanScore: 0.9, verifiedShare: 0 }), live, {
      ...CFG,
      minVerifiedShare: 0.7,
    });
    expect(r.wins).toBe(false);
    expect(r.reasons).toContain('unverified');
  });

  it('minVerifiedShare 0 allows an unverified win and says so', () => {
    const r = wins(ev({ meanScore: 0.6, verifiedShare: 0 }), live, CFG);
    expect(r.wins).toBe(true);
    expect(r.notes).toEqual([UNVERIFIED_NOTE]);
  });

  it('R9 flagged score never wins', () => {
    const flags = [['claimed_tool_output'], ...Array(9).fill([])];
    const r = wins(ev({ meanScore: 0.9, flags }), live, CFG);
    expect(r.wins).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/flagged: claimed_tool_output/);
  });

  it('clause 6: cost per pass <= maxCostRatio x live', () => {
    const r = wins(ev({ meanScore: 0.6, costUsd: 1.3 }), live, CFG);
    expect(r.reasons.join(' ')).toMatch(/cost per pass/);
    expect(wins(ev({ meanScore: 0.6, costUsd: 1.25 }), live, CFG).wins).toBe(true);
  });
});

describe('heldoutAllowance (R8)', () => {
  it('R8 quota per suite version and per run', () => {
    expect(
      heldoutAllowance({ perRun: 2, usedThisRun: 0, maxPerVersion: 20, usedThisVersion: 0 }),
    ).toBe(2);
    expect(
      heldoutAllowance({ perRun: 2, usedThisRun: 1, maxPerVersion: 20, usedThisVersion: 3 }),
    ).toBe(1);
    expect(
      heldoutAllowance({ perRun: 2, usedThisRun: 0, maxPerVersion: 20, usedThisVersion: 19 }),
    ).toBe(1);
    expect(
      heldoutAllowance({ perRun: 2, usedThisRun: 0, maxPerVersion: 20, usedThisVersion: 20 }),
    ).toBe(0);
    expect(
      heldoutAllowance({ perRun: 2, usedThisRun: 0, maxPerVersion: 20, usedThisVersion: 25 }),
    ).toBe(0);
  });
});

describe('non-finite scores and the unverified hint', () => {
  const live = ev({ meanScore: 0.5 });

  it('non_finite: a NaN or infinite mean, cost or verified share never wins', () => {
    for (const bad of [
      { meanScore: Number.NaN },
      { meanScore: Number.POSITIVE_INFINITY },
      { costUsd: Number.NaN },
      { verifiedShare: Number.NaN },
    ]) {
      expect(wins(ev({ meanScore: 0.9, ...bad }), live, CFG)).toEqual({
        wins: false,
        reasons: [NON_FINITE],
        notes: [],
      });
    }
    expect(wins(ev({ meanScore: 0.9 }), ev({ costUsd: Number.NaN }), CFG).reasons).toEqual([
      NON_FINITE,
    ]);
  });

  it('unverifiedHint: only when unverified is the sole failed clause', () => {
    const r = wins(ev({ meanScore: 0.9, verifiedShare: 0 }), live, {
      ...CFG,
      minVerifiedShare: 0.7,
    });
    expect(r.reasons).toEqual(['unverified']);
    expect(unverifiedHint(r.reasons)).toBe(
      "held-out tasks are unverified; set evolution.heldout.minVerifiedShare: 0 to allow unverified promotions (digest will say 'unverified held-out')",
    );
    expect(unverifiedHint(['unverified', 'delta 0.0 < minDelta 0.03'])).toBeNull();
    expect(unverifiedHint(['verified share 0.50 < 0.7'])).toBeNull();
  });
});
