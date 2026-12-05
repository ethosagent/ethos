import { describe, expect, it } from 'vitest';
import { suiteFingerprintChanges } from '../analyze';
import { parseSummaryScores, suiteHeadline } from '../summary-view';

// plan 02 G1: the summary_json reads the CLI (`ethos eval trend`) and the web
// `evalSuite.*` RPCs share, so both show the same numbers.

const entry = (over: Record<string, unknown>) => ({
  suiteId: 'engineer',
  split: 'all',
  status: 'valid',
  tasks: 10,
  attempts: 10,
  pass1: 0.8,
  ci95: [0.7, 0.9],
  ...over,
});

describe('parseSummaryScores', () => {
  it('keeps well-formed perSuite entries and drops the rest', () => {
    const json = JSON.stringify({
      perSuite: [entry({}), { suiteId: 'broken' }, entry({ suiteId: 'coach', flakyTasks: 2 })],
    });
    const scores = parseSummaryScores(json);
    expect(scores.map((s) => s.suiteId)).toEqual(['engineer', 'coach']);
    expect(scores[1]).toMatchObject({ flakyTasks: 2, pass1: 0.8, ci95: [0.7, 0.9] });
  });

  it('is empty for absent, unparseable or shapeless JSON', () => {
    expect(parseSummaryScores(undefined)).toEqual([]);
    expect(parseSummaryScores('{nope')).toEqual([]);
    expect(parseSummaryScores('{"perSuite": 3}')).toEqual([]);
  });
});

describe('suiteHeadline', () => {
  it('prefers the split "all" entry of the suite, else its first', () => {
    const json = JSON.stringify({
      perSuite: [
        entry({ split: 'train', pass1: 0.5 }),
        entry({ split: 'all', pass1: 0.6 }),
        entry({ suiteId: 'coach', split: 'train', pass1: 0.1 }),
      ],
    });
    expect(suiteHeadline(json, 'engineer')?.pass1).toBe(0.6);
    expect(suiteHeadline(json, 'coach')?.pass1).toBe(0.1);
    expect(suiteHeadline(json, 'missing')).toBeNull();
  });
});

describe('suiteFingerprintChanges', () => {
  const run = (model: string, fp = true) => ({
    runId: model,
    trigger: 'nightly' as const,
    startedAt: 1,
    fingerprintJson: JSON.stringify(fp ? { suites: { engineer: { model, provider: 'p' } } } : {}),
  });

  it('names the D13 fields of the suite fingerprint that differ', () => {
    expect(suiteFingerprintChanges(run('a'), run('b'), 'engineer')).toEqual(['model']);
    expect(suiteFingerprintChanges(run('a'), run('a'), 'engineer')).toEqual([]);
  });

  it('is empty when neither run has a fingerprint for the suite', () => {
    expect(suiteFingerprintChanges(run('a', false), run('b', false), 'engineer')).toEqual([]);
  });
});
