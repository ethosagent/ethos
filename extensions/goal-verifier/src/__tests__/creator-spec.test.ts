import type { GoalCheckDraft } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../canonical';
import { creatorFace, formatSpecIssues } from '../creator-spec';
import { evaluateApproval } from '../review-service';
import { checkCreatorSpec, creatorSkipReason, validateCheckSpec, verifierApplies } from '../spec';
import { build, STRONG, spec, store, useVerifierHarness, verifier } from './verifier-fixtures';

const drivers = new Set<string>(['sqlite']);
const RAW = {
  version: 1,
  checks: [STRONG],
  rubric: [],
};
const OK = { configuredDrivers: drivers, verifies: true, hasAcceptanceCriteria: false } as const;

describe('checkCreatorSpec', () => {
  it('checkCreatorSpec refuses when the verifier does not apply', () => {
    const r = checkCreatorSpec(RAW, { ...OK, verifies: false, verify: undefined });
    expect(r).toMatchObject({ ok: false, refusal: { code: 'verifier_off' } });
  });

  it('checkCreatorSpec refuses a spec with acceptance criteria', () => {
    const r = checkCreatorSpec(RAW, { ...OK, hasAcceptanceCriteria: true, verify: undefined });
    expect(r).toMatchObject({ ok: false, refusal: { code: 'conflict' } });
  });

  it('checkCreatorSpec refuses a spec with verify:false', () => {
    const r = checkCreatorSpec(RAW, { ...OK, verify: false });
    expect(r).toMatchObject({ ok: false, refusal: { code: 'conflict' } });
  });

  it('checkCreatorSpec refuses a spec on a goal that would skip verification', () => {
    for (const skip of ['small', 'origin'] as const) {
      const r = checkCreatorSpec(RAW, { ...OK, verify: undefined, skip });
      expect(r).toMatchObject({ ok: false, refusal: { code: 'conflict' } });
      if (!r.ok) expect(r.refusal.message).toContain(skip === 'small' ? 'small' : 'origin');
    }
    expect(checkCreatorSpec(RAW, { ...OK, verify: undefined, skip: null }).ok).toBe(true);
  });

  it("checkCreatorSpec returns validateCheckSpec's issues", () => {
    const bad = {
      version: 1,
      checks: [
        {
          id: 's1',
          kind: 'sql',
          description: 'row',
          driver: 'sqlite',
          dsn: 'postgres://u:p@h/db',
          query: 'select 1',
          expect: { op: 'equals', value: '1' },
        },
      ],
      rubric: [],
    };
    const r = checkCreatorSpec(bad, { ...OK, verify: undefined });
    expect(r.ok).toBe(false);
    if (!r.ok && r.refusal.code === 'invalid') {
      expect(r.refusal.issues.length).toBeGreaterThan(0);
    } else {
      throw new Error('expected an invalid refusal');
    }
  });

  it('checkCreatorSpec returns the validated spec', () => {
    const r = checkCreatorSpec(RAW, { ...OK, verify: undefined });
    const direct = validateCheckSpec(RAW, { configuredDrivers: drivers });
    expect(r.ok && direct.ok && r.spec).toEqual(direct.ok ? direct.spec : null);
    expect(r.ok).toBe(true);
  });

  it('checkCreatorSpec refuses more than the check cap', () => {
    const many = {
      version: 1,
      checks: Array.from({ length: 21 }, (_, i) => ({ ...STRONG, id: `c${i}` })),
      rubric: [],
    };
    const r = checkCreatorSpec(many, { ...OK, verify: undefined });
    expect(r).toMatchObject({ ok: false, refusal: { code: 'invalid' } });
  });
});

describe('a creator spec keeps the approval tiers', () => {
  useVerifierHarness();

  const T2 = {
    id: 'h1',
    kind: 'http' as const,
    description: 'secret header',
    method: 'GET' as const,
    url: 'https://example.com',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
    headers: { Authorization: '${secrets:TOKEN}' },
    expectStatus: 200,
  };

  it('a creator T2 spec parks for an operator', () => {
    build({ mode: 'optional' });
    const t2 = spec([T2]);
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
      verifierSpec: t2,
    });
    const latest = store.latestDraft(goal.id) as GoalCheckDraft;
    expect(latest.draftedBy).toBe('creator');
    expect(evaluateApproval(latest, 'never')).toMatchObject({ tier: 'T2', needs: 'person' });
    expect(verifier.needsApproval(goal)).toEqual({ outcome: 'park', tier: 'T2' });
  });

  it('an agent draft of a strong T0 spec still needs a person under autoApprove never', () => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
    });
    const s = spec([STRONG]);
    store.saveDraft({
      goalId: goal.id,
      spec: s,
      draftSha256: sha256Hex(JSON.stringify(s)),
      draftedBy: 'agent',
      notes: null,
    });
    const latest = store.latestDraft(goal.id) as GoalCheckDraft;
    expect(evaluateApproval(latest, 'never').needs).toBe('person');
  });
});

describe('creatorSkipReason', () => {
  const settings = {
    mode: 'optional',
    smallGoalUsd: 0.5,
    skipOrigins: new Set(['web', 'cron']),
  } as const;
  const goal = { origin: 'cli', maxAttempts: 3, maxCostUsd: 5 } as const;

  it('creatorSkipReason names the skip rule needsApproval applies, in optional mode only', () => {
    expect(creatorSkipReason(settings, goal)).toBeNull();
    expect(creatorSkipReason(settings, { ...goal, maxAttempts: 1, maxCostUsd: 0.5 })).toBe('small');
    expect(creatorSkipReason(settings, { ...goal, maxAttempts: 1, maxCostUsd: 0.51 })).toBeNull();
    expect(creatorSkipReason(settings, { ...goal, maxAttempts: 1 })).toBeNull();
    expect(creatorSkipReason(settings, { ...goal, maxAttempts: 2, maxCostUsd: 0.1 })).toBeNull();
    expect(creatorSkipReason(settings, { ...goal, origin: 'web' })).toBe('origin');
    expect(
      creatorSkipReason({ ...settings, mode: 'required' }, { ...goal, origin: 'web' }),
    ).toBeNull();
  });
});

describe('verifierApplies', () => {
  it('verifierApplies is false in mode off or outside the personality list', () => {
    expect(verifierApplies({ mode: 'off', personalities: 'all' }, 'a')).toBe(false);
    expect(verifierApplies({ mode: 'optional', personalities: 'all' }, 'a')).toBe(true);
    expect(verifierApplies({ mode: 'required', personalities: new Set(['a']) }, 'a')).toBe(true);
    expect(verifierApplies({ mode: 'required', personalities: new Set(['a']) }, 'b')).toBe(false);
  });
});

describe('formatSpecIssues and creatorFace', () => {
  const issues = [
    { path: 'checks[0]', message: 'bad\nkind' },
    { path: '', message: 'no threshold' },
    { path: 'x'.repeat(10), message: 'third' },
  ];

  it('formatSpecIssues caps, joins, cleans, truncates paths and adds the "more" line only when asked', () => {
    expect(formatSpecIssues(issues, { max: 2, sep: '; ' })).toBe(
      'checks[0]: bad\nkind; (spec): no threshold',
    );
    expect(
      formatSpecIssues(issues, { max: 1, sep: '; ', clean: (s) => s.replace('\n', ' ') }),
    ).toBe('checks[0]: bad kind');
    expect(formatSpecIssues(issues, { max: 2, sep: '\n', showMore: true })).toBe(
      'checks[0]: bad\nkind\n(spec): no threshold\n…1 more',
    );
    expect(formatSpecIssues(issues, { max: 3, sep: ',', maxPath: 4 })).toContain('xxxx…: third');
  });

  it('creatorFace asks the same owners as verifierApplies and creatorSkipReason', () => {
    const face = creatorFace({
      mode: 'optional',
      personalities: new Set(['eng']),
      smallGoalUsd: 1,
      skipOrigins: new Set(['telegram:1']),
    });
    expect(face.verifies('eng')).toBe(true);
    expect(face.verifies('other')).toBe(false);
    expect(face.creatorSkipReason({ origin: 'telegram:1' })).toBe('origin');
    expect(face.creatorSkipReason({ origin: 'cli', maxAttempts: 1, maxCostUsd: 0.5 })).toBe(
      'small',
    );
    expect(face.creatorSkipReason({ origin: 'cli', maxAttempts: undefined })).toBeNull();
  });
});
