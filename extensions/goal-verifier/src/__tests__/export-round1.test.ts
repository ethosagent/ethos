import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { ExecutableCheck, RubricItem, SecretRefString, VerifierSpec } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportGoalVerdict, type VerifiedGoalRecord, verifierOutcomeSignal } from '../export';

// G1 fix round 1: reopened goals are negatives, failure signals need a failed check, tighter redaction,
// attempts tied to the lock, and the review's six surviving mutants (M6). Base helpers mirror export.test.ts.

const ref = (name: string): SecretRefString => `\${secrets:${name}}`;
const LOCK = 'c'.repeat(64);
const test1: ExecutableCheck = {
  id: 'c1',
  description: 'unit tests pass',
  kind: 'test',
  run: 'pnpm test',
  lockFiles: ['a.test.ts'],
  report: 'junit',
};
const rubric1: RubricItem = { id: 'r1', description: 'reads well', weight: 1, evidence: ['diff'] };

describe('export fix round 1', () => {
  let store: SQLiteGoalStore;
  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
  });
  afterEach(() => store.close());

  interface A {
    perCriterion?: Array<{ id: string; evidence: string; status?: string; pass?: boolean }>;
    lockSha256?: string | undefined;
    verdict?: boolean;
  }
  function make(
    o: {
      status?: 'completed' | 'exhausted';
      level?: 'verified' | 'human' | 'unverified';
      checks?: ExecutableCheck[];
      rubric?: RubricItem[];
      attempts?: A[];
      goalText?: string;
    } = {},
  ) {
    const goal = store.create({
      userId: 'u',
      personalityId: 'eng',
      origin: 'cli',
      title: 't',
      goalText: o.goalText ?? 'goal',
    });
    const spec: VerifierSpec = {
      version: 1,
      checks: o.checks ?? [test1],
      rubric: o.rubric ?? [],
      threshold: 0.8,
    };
    store.lockChecks({
      goalId: goal.id,
      payload: {
        v: 1,
        goalId: goal.id,
        goalTextSha256: 'a'.repeat(64),
        spec,
        lockedFiles: [],
        baseline: { gitHead: null, manifestSha256: 'b'.repeat(64) },
        sandbox: { image: 'img', imagesByDriver: {} },
        judge: { panel: [] },
        tier: 'T1',
      },
      payloadSha256: LOCK,
      approvedBy: 'me',
      approvedVia: 'web',
      tier: 'T1',
    });
    (o.attempts ?? [{ perCriterion: [{ id: 'c1', evidence: '', status: 'pass' }] }]).forEach(
      (a, i) => {
        store.saveAttempt({
          goalId: goal.id,
          n: i + 1,
          sessionKey: `sk${i + 1}`,
          outputMd: 'x',
          artifacts: null,
          verdict:
            a.verdict === false
              ? null
              : ({
                  score: 1,
                  perCriterion: a.perCriterion ?? [],
                  ...('lockSha256' in a ? { lockSha256: a.lockSha256 } : { lockSha256: LOCK }),
                } as never),
          strategyUsed: 'first',
          costUsd: null,
          traceId: null,
          startedAt: 1,
          completedAt: 2,
        });
      },
    );
    store.updateStatus(goal.id, o.status ?? 'completed', {
      completedAt: 1,
      verificationLevel: o.level ?? 'verified',
    });
    return goal;
  }
  const rec = (id: string): VerifiedGoalRecord => {
    const r = exportGoalVerdict(store, id);
    if (!r) throw new Error('expected a record');
    return r;
  };
  const reopen = (id: string) =>
    store.recordReview(id, null, { kind: 'reopen', note: 'not done', decidedBy: 'me', via: 'web' });

  describe('I1: reopened goals', () => {
    it('a reopened verified goal is replay only and a failure signal at 0.9', () => {
      const g = make();
      expect(rec(g.id).eligibleFor).toEqual(['replay', 'eval', 'weights']);
      reopen(g.id);
      const r = rec(g.id);
      expect(r.eligibleFor).toEqual(['replay']);
      expect(r.reopened).toBe(true);
      expect(verifierOutcomeSignal(r)).toMatchObject({
        source: 'verifier',
        polarity: 'failure',
        confidence: 0.9,
      });
    });

    it('a non-reopened goal is unchanged: no reopened flag, success signal', () => {
      const r = rec(make().id);
      expect(r.reopened).toBeUndefined();
      expect(verifierOutcomeSignal(r)).toMatchObject({ polarity: 'success', confidence: 0.95 });
    });

    it('other review kinds do not count as a reopen', () => {
      const g = make();
      store.recordReview(g.id, null, { kind: 'accept', note: '', decidedBy: 'me', via: 'web' });
      expect(rec(g.id).eligibleFor).toEqual(['replay', 'eval', 'weights']);
    });
  });

  describe('M1: the failure signal needs a failed check', () => {
    it('an exhausted goal whose attempts never failed a check carries no signal', () => {
      const g = make({
        status: 'exhausted',
        level: 'unverified',
        attempts: [{ perCriterion: [{ id: 'c1', evidence: '', status: 'pass' }] }],
      });
      expect(verifierOutcomeSignal(rec(g.id))).toBeNull();
    });

    it('an exhausted goal with a failed check is a failure at 0.9', () => {
      const g = make({
        status: 'exhausted',
        level: 'unverified',
        attempts: [{ perCriterion: [{ id: 'c1', evidence: '', status: 'fail' }] }],
      });
      expect(verifierOutcomeSignal(rec(g.id))).toMatchObject({
        polarity: 'failure',
        confidence: 0.9,
      });
    });

    it('a rubric-only fail is a failure signal', () => {
      const g = make({
        status: 'exhausted',
        level: 'unverified',
        rubric: [rubric1],
        attempts: [
          {
            perCriterion: [
              { id: 'c1', evidence: '', status: 'pass' },
              { id: 'r1', evidence: '', status: 'fail' },
            ],
          },
        ],
      });
      expect(verifierOutcomeSignal(rec(g.id))).toMatchObject({
        polarity: 'failure',
        confidence: 0.9,
      });
    });

    it('a failed goal stamped verified with no failed check carries no success signal', () => {
      const g = make({ level: 'verified' });
      store.updateStatus(g.id, 'failed', { completedAt: 1, verificationLevel: 'verified' });
      expect(rec(g.id).finalStatus).toBe('failed');
      expect(verifierOutcomeSignal(rec(g.id))).toBeNull();
    });

    it('an exhausted goal whose attempts have no verdict carries no signal', () => {
      const g = make({ status: 'exhausted', level: 'unverified', attempts: [{ verdict: false }] });
      expect(verifierOutcomeSignal(rec(g.id))).toBeNull();
    });
  });

  describe('M2: literal http secrets', () => {
    const http = (over: Partial<Extract<ExecutableCheck, { kind: 'http' }>>): ExecutableCheck => ({
      id: 'c1',
      description: 'api is up',
      kind: 'http',
      method: 'GET',
      url: 'https://example.com/health',
      expectStatus: 200,
      ...over,
    });
    const exec = (c: ExecutableCheck) => rec(make({ checks: [c] }).id).checks[0]?.executable;

    it('literal header values are masked, names and secret refs are kept', () => {
      const e = exec(
        http({
          headers: { 'X-Api-Key': 'opaque-value-123', Authorization: ref('AUTH'), Accept: 'json' },
        }),
      );
      expect(e).toMatchObject({
        kind: 'http',
        headers: {
          'X-Api-Key': '[REDACTED:header]',
          Authorization: ref('AUTH'),
          Accept: '[REDACTED:header]',
        },
      });
      expect(JSON.stringify(e)).not.toContain('opaque-value-123');
    });

    const masked = '[REDACTED:query]';
    const urlOf = (c: ExecutableCheck | undefined) => (c?.kind === 'http' ? c.url : '');

    it('every URL query value is masked, keys are kept', () => {
      for (const k of ['token', 'key', 'password', 'secret', 'sig']) {
        const e = exec(http({ url: `https://example.com/h?page=2&${k}=opaque9876` }));
        expect(urlOf(e)).toBe(`https://example.com/h?page=${masked}&${k}=${masked}`);
      }
      expect(urlOf(exec(http({ url: 'https://example.com/h?sig=abc' })))).toBe(
        `https://example.com/h?sig=${masked}`,
      );
    });

    it('a $VAR value is masked, a secret ref is kept, a fragment survives', () => {
      expect(urlOf(exec(http({ url: 'https://example.com/h?token=$API_KEY&a=b#frag' })))).toBe(
        `https://example.com/h?token=${masked}&a=${masked}#frag`,
      );
      expect(urlOf(exec(http({ url: `https://example.com/h?token=${ref('T')}&a=1` })))).toBe(
        `https://example.com/h?token=${ref('T')}&a=${masked}`,
      );
      expect(urlOf(exec(http({ url: 'https://example.com/h/path' })))).toBe(
        'https://example.com/h/path',
      );
    });

    it('url-like strings in a command are masked', () => {
      const cmd: ExecutableCheck = {
        id: 'c1',
        description: 'curl it',
        kind: 'command',
        run: 'curl -s "https://example.com/h?sig=abc&x=1" https://other.io/p?k=v',
      } as ExecutableCheck;
      const e = exec(cmd);
      expect(e).toMatchObject({
        run: `curl -s "https://example.com/h?sig=${masked}&x=${masked}" https://other.io/p?k=${masked}`,
      });
    });

    // G1 rereview2 m1/m4: any `scheme://` URL (not only https), any case, in a command, a test run and a sql string.
    it.each([
      ['http', 'http://h.io/p?k=v&a=b', `http://h.io/p?k=${masked}&a=${masked}`],
      ['an upper-case scheme', 'HTTPS://H.IO/p?k=v', `HTTPS://H.IO/p?k=${masked}`],
      ['wss', 'wss://h.io/ws?sig=abc', `wss://h.io/ws?sig=${masked}`],
      ['s3', 's3://bkt/key?versionId=abc', `s3://bkt/key?versionId=${masked}`],
      // G5: a scheme with `+` (and `.`, `-`) is a scheme too.
      ['git+ssh', 'git+ssh://h/r?x=1', `git+ssh://h/r?x=${masked}`],
      ['svn+ssh', 'svn+ssh://h/r?x=1', `svn+ssh://h/r?x=${masked}`],
      [
        'postgres (a short sslpassword the kernel pattern misses)',
        'postgres://u@db:5432/app?sslpassword=pw9',
        `postgres://u@db:5432/app?sslpassword=${masked}`,
      ],
    ])(
      '%s: the query value is masked in a command, a test run and a sql query',
      (_n, url, want) => {
        const command = exec({
          id: 'c1',
          description: 'd',
          kind: 'command',
          run: `tool ${url}`,
        } as ExecutableCheck);
        expect(command).toMatchObject({ run: `tool ${want}` });
        const test = exec({ ...test1, run: `pnpm test --url ${url}` } as ExecutableCheck);
        expect(test).toMatchObject({ run: `pnpm test --url ${want}` });
        const sql = exec({
          id: 'c1',
          description: 'd',
          kind: 'sql',
          driver: 'postgres',
          dsn: ref('DSN'),
          query: `select '${url}'`,
          expect: { op: 'contains', value: 'x' },
        } as ExecutableCheck);
        expect(sql).toMatchObject({ query: `select '${want}'`, dsn: ref('DSN') });
      },
    );

    // G4 and the export.ts limitations: `\b` before the scheme, and non-URL `x://...?k=v` text is masked too.
    it('the scheme starts at a word boundary; a non-URL "C://x?y=z" is masked (fail-closed)', () => {
      const run = (r: string) =>
        exec({ id: 'c1', description: 'd', kind: 'command', run: r } as ExecutableCheck);
      expect(run('echo x_s3://h?k=v')).toMatchObject({ run: 'echo x_s3://h?k=v' });
      expect(run('echo C://x?y=z')).toMatchObject({ run: `echo C://x?y=${masked}` });
    });

    // I-R1: the any-scheme regex was quadratic on a long run of scheme characters with no "://".
    // The input is big enough that a quadratic scan (200k starts x up to 200k steps) takes many seconds, and
    // the bound is generous enough that a loaded CI box does not trip a linear one (a linear run measured 50-400 ms here on a machine loaded by other test runs; the quadratic regression took about two minutes).
    it.each(['a-', 'a.', 'a+'])('I-R1: a long %s run is masked in linear time', (unit) => {
      const run = unit.repeat(100_000);
      const t0 = performance.now();
      const e = exec({ id: 'c1', description: 'd', kind: 'command', run } as ExecutableCheck);
      expect(performance.now() - t0).toBeLessThan(3000);
      expect(e).toMatchObject({ run });
    });

    // m7: the scheme bound (export.ts header): a 33-character scheme is not matched (fail-open), a 32-character one is.
    it('m7: a scheme of 33 characters keeps its query; 32 is masked', () => {
      const run = (scheme: string) =>
        exec({
          id: 'c1',
          description: 'd',
          kind: 'command',
          run: `curl ${scheme}://h?k=v`,
        } as ExecutableCheck);
      const s32 = `a${'b'.repeat(31)}`;
      const s33 = `a${'b'.repeat(32)}`;
      expect(run(s32)).toMatchObject({ run: `curl ${s32}://h?k=${masked}` });
      expect(run(s33)).toMatchObject({ run: `curl ${s33}://h?k=v` });
    });

    it('text that merely contains "://" without a scheme before it is left alone', () => {
      const e = exec({
        id: 'c1',
        description: 'd',
        kind: 'command',
        run: 'echo ://x?a=b',
      } as ExecutableCheck);
      expect(e).toMatchObject({ run: 'echo ://x?a=b' });
    });
  });

  describe('M3: PII in descriptions', () => {
    it('check, rubric and executable descriptions are PII-redacted', () => {
      const g = make({
        checks: [{ ...test1, description: 'mail a@b.io after tests' }],
        rubric: [{ ...rubric1, description: 'tell c@d.io' }],
        attempts: [{ perCriterion: [{ id: 'c1', evidence: '', status: 'pass' }] }],
      });
      const r = rec(g.id);
      const json = JSON.stringify(r);
      expect(json).not.toContain('a@b.io');
      expect(json).not.toContain('c@d.io');
      expect(r.checks[0]?.description).toContain('[REDACTED:email]');
      expect(r.checks[0]?.executable.description).toContain('[REDACTED:email]');
      expect(r.rubric[0]?.description).toContain('[REDACTED:email]');
    });
  });

  describe('M4: attempts are tied to the lock', () => {
    it('drops verdicts under another lock or none', () => {
      const g = make({
        attempts: [
          {
            perCriterion: [{ id: 'c1', evidence: '', status: 'fail' }],
            lockSha256: 'e'.repeat(64),
          },
          { perCriterion: [{ id: 'c1', evidence: '', status: 'fail' }], lockSha256: undefined },
          { perCriterion: [{ id: 'c1', evidence: '', status: 'pass' }] },
        ],
      });
      expect(rec(g.id).attempts.map((a) => a.n)).toEqual([3]);
    });
  });

  describe('M6: survivors', () => {
    it('legacy pass-only criteria map to pass and fail', () => {
      const g = make({
        checks: [test1, { ...test1, id: 'c2' }],
        attempts: [
          {
            perCriterion: [
              { id: 'c1', evidence: '', pass: true },
              { id: 'c2', evidence: '', pass: false },
            ],
          },
        ],
      });
      expect(rec(g.id).attempts[0]?.checkVector).toEqual({ c1: 'pass', c2: 'fail' });
    });

    it('a goal-level lock_violation (null or unmatched attemptN) blocks eval and weights', () => {
      for (const payload of [{ detail: 'd' }, { detail: 'd', attemptN: 99 }]) {
        const g = make();
        store.appendEvent(g.id, 'lock_violation', payload);
        const r = rec(g.id);
        expect(r.eligibleFor).toEqual(['replay']);
        expect(r.attempts[0]?.flags).toEqual([]);
      }
    });

    it('an attempt without a verdict is skipped', () => {
      const g = make({
        attempts: [
          { verdict: false },
          { perCriterion: [{ id: 'c1', evidence: '', status: 'pass' }] },
        ],
      });
      expect(rec(g.id).attempts.map((a) => a.n)).toEqual([2]);
    });

    it('rubric descriptions are secret-redacted', () => {
      const tok = `ghp_${'a'.repeat(36)}`;
      const g = make({ rubric: [{ ...rubric1, description: `uses ${tok}` }] });
      expect(JSON.stringify(rec(g.id))).not.toContain(tok);
      expect(rec(g.id).rubric[0]?.description).toContain('[REDACTED');
    });
  });

  it('read-only still holds with the review read', () => {
    const g = make();
    reopen(g.id);
    const w = vi.spyOn(store, 'recordReview');
    rec(g.id);
    expect(w).not.toHaveBeenCalled();
  });
});
