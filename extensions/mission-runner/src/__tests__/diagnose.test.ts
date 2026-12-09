// The rule table of the failure diagnosis (plan D1): one case per row, with the strings past runs recorded
// verbatim (~/ethos-test/state*/goals.db). Enforcer: `classifyFailure` and `ownerPausedIn` (act/diagnose.ts),
// fed by `buildEvidencePack` (act/diagnose-evidence.ts).

import type { MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { classifyFailure, type Diagnosis, infraFiles, ownerPausedIn } from '../act/diagnose';
import { buildEvidencePack, type DiagnoseGoalEvent } from '../act/diagnose-evidence';

/** Classifies a goal whose events are `events` (oldest first), as `writeDiagnosis` does. */
function classify(
  events: Array<[string, Record<string, unknown>]>,
  opts: { interrupted?: boolean; previous?: string[]; errorText?: string } = {},
): Diagnosis {
  const rows: DiagnoseGoalEvent[] = events.map(([eventType, payload], i) => ({
    eventType,
    payload,
    createdAt: 1_000 + i,
  }));
  const pack = buildEvidencePack(
    { goal: () => ({ status: 'failed', errorText: opts.errorText ?? null }), events: () => rows },
    'g1',
  );
  return classifyFailure({
    signals: pack.signals,
    interrupted: opts.interrupted ?? pack.restarted,
    ...(opts.previous ? { previous: opts.previous } : {}),
  });
}

const pick = (d: Diagnosis) => ({
  cause: d.cause,
  rule: d.rule,
  action: d.action,
  ethosBug: d.ethosBug,
});

describe('classifyFailure: one case per rule-table row', () => {
  it('llm_error "Codex Responses API stream error: no detail" is an Ethos bug: alert and park, no silent retry', () => {
    const d = classify([
      ['error', { error: 'Codex Responses API stream error: no detail', code: 'llm_error' }],
    ]);
    expect(pick(d)).toEqual({
      cause: 'ethos_bug',
      rule: 'provider_stream_error',
      action: 'park',
      ethosBug: true,
    });
    expect(d.excerpt).toBe('Codex Responses API stream error: no detail');
    expect(d.fix).toBe('file the evidence; Retry item when fixed');
  });

  it('unresolved_session "this goal is a mission goal but no mission resolves" is an Ethos bug', () => {
    const d = classify([
      [
        'error',
        {
          error: 'this goal is a mission goal but no mission resolves',
          code: 'unresolved_session',
        },
      ],
    ]);
    expect(pick(d)).toMatchObject({
      cause: 'ethos_bug',
      rule: 'unresolved_session',
      action: 'park',
    });
  });

  it('"Aborted" with an owner pause or a restart in the window is the environment: retried, no cycle spent', () => {
    const d = classify([['error', { error: 'Aborted', code: 'aborted' }]], { interrupted: true });
    expect(pick(d)).toEqual({
      cause: 'environment',
      rule: 'aborted_by_pause',
      action: 'retry',
      ethosBug: false,
    });
    expect(d.counted).toBe(false);
  });

  it('"Aborted" after a runtime shutdown (the goal errorText) counts as a restart', () => {
    const d = classify([['error', { error: 'Aborted', code: 'aborted' }]], {
      errorText: 'Interrupted: the runtime shut down',
    });
    expect(d.rule).toBe('aborted_by_pause');
  });

  it('"Aborted" with no pause, shutdown or restart recorded is an Ethos bug', () => {
    const d = classify([['error', { error: 'Aborted', code: 'aborted' }]]);
    expect(pick(d)).toEqual({
      cause: 'ethos_bug',
      rule: 'aborted_unexplained',
      action: 'park',
      ethosBug: true,
    });
    expect(d.counted).toBe(true);
  });

  it('test_infra_changed from deps and config only (the old rules) is a verifier false positive', () => {
    const reason =
      'test_infra_changed: package.json changed: package.json; test infra changed: jest.config.cjs (**/jest.config.*); test infra changed: package-lock.json (**/package-lock.json)';
    expect(infraFiles(reason)).toEqual(['package.json', 'jest.config.cjs', 'package-lock.json']);
    const d = classify([['review_requested', { reason, attemptN: 1 }]]);
    expect(pick(d)).toMatchObject({
      cause: 'ethos_bug',
      rule: 'infra_false_positive',
      action: 'park',
    });
  });

  it('a real tamper (a locked test file) is the agent: retried with "do not edit the locked files X"', () => {
    const reason = 'test_infra_changed: test infra changed: tests/app.test.ts (tests/**)';
    const d = classify([['review_requested', { reason, attemptN: 1 }]]);
    expect(pick(d)).toEqual({
      cause: 'agent_code',
      rule: 'locked_file_changed',
      action: 'retry',
      ethosBug: false,
    });
    expect(d.fix).toBe('do not edit the locked files: tests/app.test.ts');
  });

  it('the same tamper on the next attempt is classified and blocked, not retried again', () => {
    const reason = 'test_infra_changed: test infra changed: tests/app.test.ts (tests/**)';
    const d = classify([['review_requested', { reason }]], { previous: ['locked_file_changed'] });
    expect(pick(d)).toMatchObject({ rule: 'locked_file_changed_again', action: 'block' });
  });

  it('lock_violation "workspace baseline listing differs from the lock" is an Ethos bug', () => {
    const d = classify([
      [
        'lock_violation',
        { detail: 'workspace baseline listing differs from the lock', attemptN: 1 },
      ],
      [
        'review_requested',
        { reason: 'lock_violation: workspace baseline listing differs from the lock' },
      ],
    ]);
    expect(pick(d)).toMatchObject({ cause: 'ethos_bug', rule: 'baseline_lock_mismatch' });
  });

  it('score 0 with an unjudged rubric is the environment: no judge model', () => {
    const d = classify([
      [
        'verify_done',
        {
          decision: 'review',
          score: 0,
          reason: 'unverifiable rubric item minimal-conventional-foundation',
        },
      ],
      ['review_requested', { reason: 'unverifiable rubric item minimal-conventional-foundation' }],
    ]);
    expect(pick(d)).toMatchObject({
      cause: 'environment',
      rule: 'no_judge_model',
      action: 'block',
    });
    expect(d.fix).toContain('configure a cross-family judge model in config.yaml');
  });

  it('score 0 with empty gaps otherwise is an Ethos bug (the verifier gave nothing actionable)', () => {
    const d = classify([
      ['verify_done', { attemptN: 2, decision: 'retry', score: 0 }],
      ['complete_rejected', { score: 0, gaps: [] }],
    ]);
    expect(pick(d)).toMatchObject({ cause: 'ethos_bug', rule: 'verifier_no_gaps', action: 'park' });
  });

  it("a seed divergence the mission's own failed goal left is a free retry, never the owner's job (finding 7)", () => {
    const signals = [
      {
        kind: 'error' as const,
        code: 'mission_seed_failed',
        text: 'mission_seed_failed: seed_folder_diverged: src/auth/session.ts',
        at: 1,
      },
    ];
    const own = classifyFailure({ signals, interrupted: false, ownSeedLeftovers: true });
    expect(pick(own)).toMatchObject({ cause: 'environment', rule: 'seed_own_leftovers' });
    expect(own).toMatchObject({ action: 'retry', counted: false });
    expect(own.fix).toMatch(/^nothing:/);
    const other = classifyFailure({ signals, interrupted: false });
    expect(other).toMatchObject({ rule: 'seed_blocked', action: 'block', counted: true });
  });

  it('mission_seed_failed: seed_folder_not_empty is the environment, with the folder fix', () => {
    const d = classify([
      [
        'error',
        {
          error:
            'mission_seed_failed: seed_folder_not_empty: the workspace folder already holds files this goal did not start from, so nothing was changed; land or move them, or retry the earlier item first',
          code: 'mission_seed_failed',
        },
      ],
    ]);
    expect(pick(d)).toMatchObject({
      cause: 'environment',
      rule: 'seed_folder_not_empty',
      action: 'block',
    });
    expect(d.fix).toContain('`workspace.folder`');
  });

  it.each([
    ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock', 'sandbox_unavailable'],
    ['npm error getaddrinfo ENOTFOUND registry.npmjs.org', 'network'],
    ['npm error gyp ERR! cwd /work/node_modules/better-sqlite3', 'missing_tool'],
    ['401 Unauthorized: invalid api key', 'credentials'],
  ])('the environment: an error %s is %s, blocked with the exact fix', (text, rule) => {
    const d = classify([
      ['error', { error: `npm test failed: ${text}`, code: 'execution_failed' }],
    ]);
    expect(pick(d)).toMatchObject({ cause: 'environment', rule, action: 'block' });
    expect(d.fix).toMatch(/Retry$/);
  });

  // Finding 3: a check's gap or a reviewer's reason quotes the work's own output. An auth item's tests print
  // "401 Unauthorized" by design, so that text is the item's failing checks, never the mission's credentials.
  // Tradeoff: a check that failed because the box truly lost the network now reads as failing checks (a bounded
  // retry, `AUTO_RETRIES`) instead of a network block.
  it.each([
    ['401 Unauthorized: invalid api key'],
    ['npm error getaddrinfo ENOTFOUND registry.npmjs.org'],
    ['connect ECONNREFUSED 127.0.0.1:5432'],
  ])('a rejected gap quoting %s is failing checks, retried', (text) => {
    const d = classify([
      ['complete_rejected', { score: 0.5, gaps: [`login rejects a bad token: ${text}`] }],
    ]);
    expect(pick(d)).toMatchObject({ cause: 'agent_code', rule: 'failing_checks', action: 'retry' });
  });

  it("a review reason quoting a 401 is not the mission's credentials", () => {
    const d = classify([['review_requested', { reason: 'tests expect 401 Unauthorized' }]]);
    expect(d.rule).not.toBe('credentials');
  });

  it('a real credential error from the model provider still blocks', () => {
    const d = classify([
      ['error', { error: '401 Unauthorized: invalid api key', code: 'llm_error' }],
    ]);
    expect(pick(d)).toMatchObject({ cause: 'environment', rule: 'credentials', action: 'block' });
  });

  it('failing checks with gaps when the attempts ran out is the agent: retried with the gap in the fix', () => {
    const d = classify([
      ['complete_rejected', { score: 0.5, gaps: ['streak test: expected 3, got 2'] }],
    ]);
    expect(pick(d)).toEqual({
      cause: 'agent_code',
      rule: 'failing_checks',
      action: 'retry',
      ethosBug: false,
    });
    expect(d.fix).toBe('make the failing checks pass: streak test: expected 3, got 2');
  });

  describe('output_expectation_mismatch: the command passed, the locked output expectation did not', () => {
    const gapOf = (exit: string, tail: string): string => `build-and-tests: ${exit}\n${tail}`;

    it('"# fail 0" expected but Node 24 prints "ℹ fail 0": the check is wrong, so it is the spec', () => {
      const d = classify([
        [
          'complete_rejected',
          {
            score: 0.5,
            gaps: [
              gapOf(
                'stdout must contain "# fail 0" but does not',
                'ℹ tests 12\nℹ pass 12\nℹ fail 0',
              ),
            ],
          },
        ],
      ]);
      expect(pick(d)).toEqual({
        cause: 'spec',
        rule: 'output_expectation_mismatch',
        action: 'retry',
        ethosBug: false,
      });
    });

    it('an exit-code failure stays the agent', () => {
      const d = classify([
        [
          'complete_rejected',
          { score: 0.5, gaps: [gapOf('exit code must be 0 but was 1', 'ℹ fail 0')] },
        ],
      ]);
      expect(pick(d)).toMatchObject({ cause: 'agent_code', rule: 'failing_checks' });
    });

    it.each(['# fail 3', 'ℹ fail 3', 'not ok 1 - streak'])(
      'real test failures in the output ("%s") stay the agent',
      (tail) => {
        const d = classify([
          [
            'complete_rejected',
            { score: 0.5, gaps: [gapOf('stdout must contain "# fail 0" but does not', tail)] },
          ],
        ]);
        expect(pick(d)).toMatchObject({ cause: 'agent_code', rule: 'failing_checks' });
      },
    );

    it('one gap that is not an output expectation keeps the whole verdict with the agent', () => {
      const d = classify([
        [
          'complete_rejected',
          {
            score: 0.5,
            gaps: [
              gapOf('stderr must match regex "/x/" but does not', 'ℹ fail 0'),
              'streak test: expected 3, got 2',
            ],
          },
        ],
      ]);
      expect(pick(d)).toMatchObject({ cause: 'agent_code', rule: 'failing_checks' });
    });
  });

  it('weak_spec is the spec: retried so the checks are drafted again', () => {
    const d = classify([['review_requested', { reason: 'weak_spec: no strong check' }]]);
    expect(pick(d)).toMatchObject({ cause: 'spec', rule: 'weak_spec', action: 'retry' });
  });

  it('too many failing checks is too big: split by the failing checks, at most 3 parts', () => {
    const gaps = ['a', 'b', 'c', 'd'];
    const d = classify([
      ['complete_rejected', { score: 0.1, gaps }],
      ['review_requested', { reason: 'too many failing checks' }],
    ]);
    expect(pick(d)).toMatchObject({ cause: 'spec', rule: 'too_big', action: 'split' });
    expect(d.split?.map((p) => p.body)).toEqual([
      'Make these checks pass: a; b',
      'Make these checks pass: c; d',
    ]);
    // One failing check is no split: the spec is redrafted instead.
    const one = classify([
      ['complete_rejected', { score: 0.1, gaps: ['a'] }],
      ['review_requested', { reason: 'too many failing checks' }],
    ]);
    expect(pick(one)).toMatchObject({ rule: 'weak_spec', action: 'retry' });
  });

  it('nothing matching is unknown: blocked with the evidence, never a question', () => {
    const d = classify([['error', { error: 'something odd', code: 'execution_failed' }]]);
    expect(pick(d)).toEqual({ cause: 'unknown', rule: 'none', action: 'block', ethosBug: false });
    expect(d.excerpt).toBe('something odd');
    expect(classify([]).rule).toBe('none');
  });

  it('the newest signal decides: run2 goal g_bb61 ended on its test_infra_changed review', () => {
    const d = classify([
      ['complete_rejected', { score: 0, gaps: [] }],
      ['error', { error: 'Aborted', code: 'aborted' }],
      [
        'review_requested',
        {
          reason:
            'test_infra_changed: package.json changed: package.json; test infra changed: package-lock.json (**/package-lock.json)',
        },
      ],
    ]);
    expect(d.rule).toBe('infra_false_positive');
  });
});

describe('ownerPausedIn', () => {
  const ev = (at: string, reason_code: string): MissionEvent => ({
    id: at,
    missionId: 'm1',
    traceId: 't',
    parentId: null,
    kind: 'state_changed',
    actor: 'cli',
    refStore: null,
    refId: null,
    payloadJson: JSON.stringify({ paused: true, reason_code }),
    redacted: false,
    at,
  });

  it('sees an owner pause inside the window only', () => {
    const events = [ev('2026-12-08T13:03:15.691Z', 'owner_paused')];
    const at = Date.parse('2026-12-08T13:03:15.691Z');
    expect(ownerPausedIn(events, at - 1_000, at + 1_000)).toBe(true);
    expect(ownerPausedIn(events, at + 120_000, at + 200_000)).toBe(false);
    expect(
      ownerPausedIn([ev('2026-12-08T13:03:15.691Z', 'missions_disabled')], at - 1, at + 1),
    ).toBe(false);
  });
});
