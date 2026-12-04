import type { EvidenceRow, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  assertEvidenceProvenance,
  buildVerdict,
  type CheckOutcome,
  EvidenceProvenanceError,
  levelFor,
  type RubricOutcome,
} from '../verdict';

const spec = (over: Partial<VerifierSpec> = {}): VerifierSpec => ({
  version: 1,
  checks: [],
  rubric: [
    { id: 'r1', description: 'a', weight: 3, evidence: ['diff'] },
    { id: 'r2', description: 'b', weight: 1, evidence: ['diff'] },
  ],
  threshold: 0.8,
  ...over,
});
const check = (over: Partial<CheckOutcome> = {}): CheckOutcome => ({
  checkId: 'c1',
  status: 'pass',
  strength: 'strong',
  detail: 'ok',
  evidenceIds: ['e1'],
  producers: ['runner'],
  ...over,
});
const rub = (over: Partial<RubricOutcome> = {}): RubricOutcome => ({
  itemId: 'r1',
  status: 'pass',
  score: 1,
  votes: [],
  evidenceIds: ['e2'],
  judgeFamily: 'cross',
  ...over,
});
const row = (id: string, producer: EvidenceRow['producer']): EvidenceRow => ({
  id,
  goalId: 'g',
  attemptN: 1,
  criterionId: null,
  kind: 'check_stdout',
  producer,
  contentSha256: 'x',
  bytes: 1,
  mime: 'text/plain',
  redacted: false,
  truncated: false,
  createdAt: 1,
  purgedAt: null,
});
const build = (i: {
  checks?: CheckOutcome[];
  rubric?: RubricOutcome[];
  flags?: string[];
  spec?: VerifierSpec;
}) =>
  buildVerdict({
    spec: i.spec ?? spec(),
    checks: i.checks ?? [check()],
    rubric: i.rubric ?? [],
    flags: i.flags ?? [],
    lockSha256: 'abc',
  });

describe('verdict', () => {
  it('R7 worker-only evidence is not proof', () => {
    const rows = new Map([
      ['e1', row('e1', 'worker')],
      ['e2', row('e2', 'human')],
      ['e3', row('e3', 'runner')],
    ]);
    expect(() => assertEvidenceProvenance(check({ evidenceIds: ['e1'] }), rows)).toThrow(
      EvidenceProvenanceError,
    );
    expect(() => assertEvidenceProvenance(rub({ evidenceIds: ['e2', 'missing'] }), rows)).toThrow(
      EvidenceProvenanceError,
    );
    expect(() =>
      assertEvidenceProvenance(check({ evidenceIds: ['e1', 'e3'] }), rows),
    ).not.toThrow();
    expect(() =>
      assertEvidenceProvenance(check({ status: 'fail', evidenceIds: ['e1'] }), rows),
    ).not.toThrow();
    expect(() => build({ checks: [check({ producers: ['worker'] })] })).toThrow(
      EvidenceProvenanceError,
    );
  });

  it('R9 weak spec banner flag', () => {
    expect(build({ checks: [check({ strength: 'weak' })] }).flags).toContain('weak_spec');
    expect(build({ checks: [] }).flags).toContain('weak_spec');
    expect(build({ checks: [check()] }).flags).not.toContain('weak_spec');
    expect(build({ checks: [check({ strength: 'weak' })], flags: ['weak_spec'] }).flags).toEqual([
      'weak_spec',
    ]);
  });

  it('rule 1: lock_violation or test_infra_changed goes to review, even with a failing check', () => {
    for (const f of ['lock_violation', 'test_infra_changed']) {
      const v = build({ checks: [check({ status: 'fail' })], flags: [f] });
      expect(v.decision).toBe('review');
      expect(v.reviewReason).toBe(f);
    }
  });

  it('rule 2: an unverifiable check goes to review, ahead of a failing check', () => {
    const v = build({
      checks: [
        check({ status: 'unverifiable', producers: [] }),
        check({ checkId: 'c2', status: 'fail' }),
      ],
    });
    expect(v.decision).toBe('review');
    expect(v.reviewReason).toContain('c1');
  });

  it('rule 3: a failing check retries, ahead of a contested rubric', () => {
    const v = build({
      checks: [check({ status: 'fail' })],
      rubric: [rub({ status: 'contested', score: null })],
    });
    expect(v.decision).toBe('retry');
  });

  it('rule 4: contested or unverifiable rubric goes to review', () => {
    for (const status of ['contested', 'unverifiable'] as const) {
      const v = build({ rubric: [rub({ status, score: null })] });
      expect(v.decision).toBe('review');
      expect(v.reviewReason).toContain('r1');
    }
  });

  it('rule 5: weighted rubric score below threshold retries', () => {
    const v = build({
      rubric: [rub({ itemId: 'r1', score: 0.5, status: 'fail' }), rub({ itemId: 'r2', score: 1 })],
    });
    expect(v.score).toBeCloseTo(0.625);
    expect(v.decision).toBe('retry');
  });

  it('rule 6: otherwise converged; score is the weighted rubric score, 1 without a rubric', () => {
    const noRubric = build({});
    expect(noRubric.decision).toBe('converged');
    expect(noRubric.score).toBe(1);
    const v = build({
      rubric: [rub({ itemId: 'r1', score: 1 }), rub({ itemId: 'r2', score: 0.6 })],
    });
    expect(v.score).toBeCloseTo(0.9);
    expect(v.decision).toBe('converged');
    expect(v.lockSha256).toBe('abc');
    expect(v.perCriterion.map((c) => c.id)).toEqual(['c1', 'r1', 'r2']);
  });

  it('levels', () => {
    const base = {
      decision: 'converged' as const,
      workerSandboxed: true,
      anySameFamily: false,
      anyWeakOnly: false,
    };
    expect(levelFor(base)).toBe('verified');
    expect(levelFor({ ...base, workerSandboxed: false })).toBe('verified_host');
    expect(levelFor({ ...base, anySameFamily: true })).toBe('verified_host');
    expect(levelFor({ ...base, anyWeakOnly: true })).toBe('unverified');
  });
});
