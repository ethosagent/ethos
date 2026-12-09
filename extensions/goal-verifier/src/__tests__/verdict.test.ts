import type { EvidenceRow, ExecutableCheck, VerifierSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  buildVerdict,
  type CheckOutcome,
  INFRA_REVIEW_FLAGS,
  levelFor,
  type RubricOutcome,
  TAMPER_FLAGS,
} from '../verdict';

const strongCmd: ExecutableCheck = {
  id: 'c1',
  description: 'd',
  kind: 'command',
  run: 'true',
  stdout: { op: 'contains', value: 'ok' },
};
const weakCmd: ExecutableCheck = { id: 'c1', description: 'd', kind: 'command', run: 'true' };
const spec = (over: Partial<VerifierSpec> = {}): VerifierSpec => ({
  version: 1,
  checks: [strongCmd],
  rubric: [],
  threshold: 0.8,
  ...over,
});
const rubricSpec = (threshold = 0.8): VerifierSpec =>
  spec({
    rubric: [
      { id: 'r1', description: 'a', weight: 3, evidence: ['diff'] },
      { id: 'r2', description: 'b', weight: 1, evidence: ['diff'] },
    ],
    threshold,
  });
const check = (over: Partial<CheckOutcome> = {}): CheckOutcome => ({
  checkId: 'c1',
  status: 'pass',
  strength: 'strong',
  detail: 'ok',
  evidenceIds: ['e1'],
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
const evidence = new Map([
  ['e1', row('e1', 'runner')],
  ['e2', row('e2', 'judge')],
  ['w', row('w', 'worker')],
  ['h', row('h', 'human')],
]);
const bothRubric = [rub({ itemId: 'r1' }), rub({ itemId: 'r2' })];
const build = (i: {
  checks?: CheckOutcome[];
  rubric?: RubricOutcome[];
  flags?: string[];
  spec?: VerifierSpec;
  workerSandboxed?: boolean;
}) =>
  buildVerdict({
    spec: i.spec ?? spec(),
    checks: i.checks ?? [check()],
    rubric: i.rubric ?? [],
    flags: i.flags ?? [],
    lockSha256: 'abc',
    evidence,
    workerSandboxed: i.workerSandboxed ?? true,
  });

describe('R7 worker-only evidence is not proof', () => {
  it('a check pass on worker rows throws', () => {
    expect(() => build({ checks: [check({ evidenceIds: ['w'] })] })).toThrow(
      expect.objectContaining({ code: 'evidence_provenance' }),
    );
  });
  it('a check pass on human rows throws', () => {
    expect(() => build({ checks: [check({ evidenceIds: ['h'] })] })).toThrow(
      expect.objectContaining({ code: 'evidence_provenance' }),
    );
  });
  it('a rubric pass on worker-only evidence throws', () => {
    expect(() =>
      build({
        spec: rubricSpec(),
        rubric: [rub({ itemId: 'r1', evidenceIds: ['w'] }), rub({ itemId: 'r2' })],
      }),
    ).toThrow(expect.objectContaining({ code: 'evidence_provenance' }));
  });
  it('unknown evidence ids are no proof', () => {
    expect(() => build({ checks: [check({ evidenceIds: ['nope'] })] })).toThrow(
      expect.objectContaining({ code: 'evidence_provenance' }),
    );
  });
  it('one runner row alongside worker rows is proof', () => {
    expect(build({ checks: [check({ evidenceIds: ['w', 'e1'] })] }).decision).toBe('converged');
  });
  it('a failing check on worker rows does not throw', () => {
    expect(build({ checks: [check({ status: 'fail', evidenceIds: ['w'] })] }).decision).toBe(
      'retry',
    );
  });
});

describe('R9 weak spec banner flag', () => {
  it('flags a spec whose only check is weak', () => {
    const v = build({ spec: spec({ checks: [weakCmd] }), checks: [check({ strength: 'weak' })] });
    expect(v.flags).toContain('weak_spec');
  });
  it('flags a spec with no checks', () => {
    expect(build({ spec: spec({ checks: [] }), checks: [] }).flags).toContain('weak_spec');
  });
  it('does not flag a spec with a strong check', () => {
    expect(build({}).flags).not.toContain('weak_spec');
  });
  it('does not duplicate a flag the caller passed', () => {
    const v = build({ spec: spec({ checks: [weakCmd] }), flags: ['weak_spec'] });
    expect(v.flags).toEqual(['weak_spec']);
  });
  it('derives weakness from the locked spec, not the outcome claim', () => {
    const v = build({ spec: spec({ checks: [weakCmd] }), checks: [check({ strength: 'strong' })] });
    expect(v.flags).toContain('weak_spec');
  });
});

describe('decision rules', () => {
  it('rule 1: lock_violation goes to review', () => {
    expect(build({ flags: ['lock_violation'] }).reviewReason).toBe('lock_violation');
  });
  it('rule 1: test_infra_changed goes to review ahead of a failing check', () => {
    const v = build({ checks: [check({ status: 'fail' })], flags: ['test_infra_changed'] });
    expect(v.decision).toBe('review');
    expect(v.reviewReason).toBe('test_infra_changed');
  });
  it('INFRA_REVIEW_FLAGS: rule 1b still reviews in standard mode, after tamper', () => {
    for (const f of INFRA_REVIEW_FLAGS) {
      const v = build({ checks: [check({ status: 'fail' })], flags: [f] });
      expect(v.decision).toBe('review');
      expect(v.reviewReason).toBe(f);
    }
    const both = build({ flags: ['runner_config_changed', 'test_infra_changed'] });
    expect(both.reviewReason).toBe('test_infra_changed');
    expect(TAMPER_FLAGS as readonly string[]).not.toContain('deps_changed');
    // Informational: locked_tests_unseen alone decides nothing.
    expect(build({ flags: ['locked_tests_unseen'] }).decision).toBe('converged');
  });
  it('rule 1 outranks rule 2', () => {
    const v = build({
      checks: [check({ status: 'unverifiable' })],
      flags: ['lock_violation'],
    });
    expect(v.reviewReason).toBe('lock_violation');
  });
  it('rule 2: an unverifiable check goes to review, ahead of a failing check', () => {
    const s = spec({ checks: [strongCmd, { ...strongCmd, id: 'c2' }] });
    const v = build({
      spec: s,
      checks: [check({ status: 'unverifiable' }), check({ checkId: 'c2', status: 'fail' })],
    });
    expect(v.decision).toBe('review');
    expect(v.reviewReason).toContain('c1');
  });
  it('rule 3: a failing check retries, ahead of a contested rubric', () => {
    const v = build({
      spec: rubricSpec(),
      checks: [check({ status: 'fail' })],
      rubric: [rub({ itemId: 'r1', status: 'contested', score: null }), rub({ itemId: 'r2' })],
    });
    expect(v.decision).toBe('retry');
  });
  it('rule 4: a contested rubric item goes to review', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', status: 'contested', score: null }), rub({ itemId: 'r2' })],
    });
    expect(v.decision).toBe('review');
    expect(v.reviewReason).toContain('r1');
  });
  it('rule 4: an unverifiable rubric item goes to review', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1' }), rub({ itemId: 'r2', status: 'unverifiable', score: null })],
    });
    expect(v.decision).toBe('review');
    expect(v.reviewReason).toContain('r2');
  });
  it('rule 5: weighted score below threshold retries', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', score: 0.5, status: 'fail' }), rub({ itemId: 'r2', score: 1 })],
    });
    expect(v.score).toBeCloseTo(0.25);
    expect(v.decision).toBe('retry');
  });
  it('rule 6: converged with score 1 when there is no rubric', () => {
    const v = build({});
    expect(v.decision).toBe('converged');
    expect(v.score).toBe(1);
    expect(v.lockSha256).toBe('abc');
  });
  it('rule 6: converged with the weighted rubric score', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', score: 1 }), rub({ itemId: 'r2', score: 0.6 })],
    });
    expect(v.score).toBeCloseTo(0.9);
    expect(v.decision).toBe('converged');
    expect(v.perCriterion.map((c) => c.id)).toEqual(['c1', 'r1', 'r2']);
  });
});

describe('score bounds', () => {
  it('a score equal to the threshold converges', () => {
    const v = build({
      spec: rubricSpec(0.5),
      rubric: [rub({ itemId: 'r1', score: 0.5 }), rub({ itemId: 'r2', score: 0.5 })],
    });
    expect(v.decision).toBe('converged');
  });
  it('a NaN score goes to review', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', score: Number.NaN }), rub({ itemId: 'r2' })],
    });
    expect(v.decision).toBe('review');
  });
  it('a score above 1 goes to review', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', score: 5 }), rub({ itemId: 'r2' })],
    });
    expect(v.decision).toBe('review');
  });
  it('a failing item contributes 0 whatever its score', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', status: 'fail', score: 0.9 }), rub({ itemId: 'r2', score: 1 })],
    });
    expect(v.score).toBeCloseTo(0.25);
  });
  it('a pass with a null score counts as 1', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', score: null }), rub({ itemId: 'r2' })],
    });
    expect(v.score).toBe(1);
  });
  it('zero total weight scores 0 and retries', () => {
    const s = spec({ rubric: [{ id: 'r1', description: 'a', weight: 0, evidence: ['diff'] }] });
    const v = build({ spec: s, rubric: [rub({ itemId: 'r1' })] });
    expect(v.score).toBe(0);
    expect(v.decision).toBe('retry');
  });
});

describe('coverage', () => {
  it('a missing check outcome goes to review', () => {
    const v = build({ checks: [] });
    expect(v.decision).toBe('review');
    expect(v.reviewReason).toBe('missing outcome c1');
  });
  it('a missing rubric outcome goes to review', () => {
    const v = build({ spec: rubricSpec(), rubric: [rub({ itemId: 'r1' })] });
    expect(v.decision).toBe('review');
    expect(v.reviewReason).toBe('missing outcome r2');
  });
  it('an unknown rubric id throws', () => {
    expect(() => build({ rubric: [rub({ itemId: 'zzz' })] })).toThrow(
      expect.objectContaining({ code: 'outcome_coverage' }),
    );
  });
  it('an unknown check id throws', () => {
    expect(() => build({ checks: [check(), check({ checkId: 'zzz' })] })).toThrow(
      expect.objectContaining({ code: 'outcome_coverage' }),
    );
  });
  it('a duplicate check outcome throws', () => {
    expect(() => build({ checks: [check(), check()] })).toThrow(
      expect.objectContaining({ code: 'outcome_coverage' }),
    );
  });
  it('a duplicate rubric outcome throws', () => {
    expect(() =>
      build({ spec: rubricSpec(), rubric: [...bothRubric, rub({ itemId: 'r1' })] }),
    ).toThrow(expect.objectContaining({ code: 'outcome_coverage' }));
  });
});

describe('levels', () => {
  const base = { weakSpec: false, anySameFamily: false, workerSandboxed: true };
  it('sandboxed, cross-family, strong is verified', () => {
    expect(levelFor(base)).toBe('verified');
  });
  it('a host worker is verified_host', () => {
    expect(levelFor({ ...base, workerSandboxed: false })).toBe('verified_host');
  });
  it('a same-family judge is verified_host', () => {
    expect(levelFor({ ...base, anySameFamily: true })).toBe('verified_host');
  });
  it('a weak spec is unverified', () => {
    expect(levelFor({ ...base, weakSpec: true })).toBe('unverified');
  });
  it('a weak spec on a host worker is unverified', () => {
    expect(levelFor({ ...base, weakSpec: true, workerSandboxed: false })).toBe('unverified');
  });
  it('a weak spec with a same-family judge is unverified', () => {
    expect(levelFor({ ...base, weakSpec: true, anySameFamily: true })).toBe('unverified');
  });
  it('a converged verdict is stamped verified', () => {
    expect(build({}).verification).toBe('verified');
  });
  it('a same-family rubric stamps verified_host', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', judgeFamily: 'same' }), rub({ itemId: 'r2' })],
    });
    expect(v.verification).toBe('verified_host');
  });
  it('a non-converged verdict is not stamped', () => {
    expect(build({ checks: [check({ status: 'fail' })] }).verification).toBeUndefined();
  });
});

describe('fix round 2', () => {
  it('a NaN threshold retries', () => {
    expect(build({ spec: rubricSpec(Number.NaN), rubric: bothRubric }).decision).toBe('retry');
  });
  it('an infinite rubric weight retries', () => {
    const s = rubricSpec();
    s.rubric[0] = {
      id: 'r1',
      description: 'a',
      weight: Number.POSITIVE_INFINITY,
      evidence: ['diff'],
    };
    expect(build({ spec: s, rubric: bothRubric }).decision).toBe('retry');
  });
  it('a pass with a negative score goes to review', () => {
    const v = build({
      spec: rubricSpec(),
      rubric: [rub({ itemId: 'r1', score: -0.5 }), rub({ itemId: 'r2' })],
    });
    expect(v.decision).toBe('review');
    expect(v.reviewReason).toBe('unverifiable rubric item r1');
  });
  it('a host worker stamps verified_host on a converged verdict', () => {
    expect(build({ workerSandboxed: false }).verification).toBe('verified_host');
  });
  it('a check pass citing only a judge row throws', () => {
    expect(() => build({ checks: [check({ evidenceIds: ['e2'] })] })).toThrow(
      expect.objectContaining({ code: 'evidence_provenance' }),
    );
  });
  it('a rubric pass citing only a runner row throws', () => {
    expect(() =>
      build({
        spec: rubricSpec(),
        rubric: [rub({ itemId: 'r1', evidenceIds: ['e1'] }), rub({ itemId: 'r2' })],
      }),
    ).toThrow(expect.objectContaining({ code: 'evidence_provenance' }));
  });
  it('check strength comes from the locked spec, not the outcome claim', () => {
    const v = build({ spec: spec({ checks: [weakCmd] }), checks: [check({ strength: 'strong' })] });
    expect(v.perCriterion[0]?.strength).toBe('weak');
  });
});
