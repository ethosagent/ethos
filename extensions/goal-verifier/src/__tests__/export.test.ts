import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type {
  ExecutableCheck,
  GoalStatus,
  RubricItem,
  SecretRefString,
  VerificationLevel,
  VerifierSpec,
} from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportGoalVerdict, type VerifiedGoalRecord } from '../export';

// G1: the read-only, deterministic record of a locked goal for replay, eval and training consumers.
// Pins every eligibility rule (one positive and one negative each), every confidence, the redaction and
// the "hashes, never bytes" guarantee in export.ts.

const T0 = Date.parse('2026-03-01T00:00:00Z');
// A secret reference, written so the lint rule against `${` in plain strings stays quiet.
const ref = (name: string): SecretRefString => `\${secrets:${name}}`;
const TOKEN = `ghp_${'a'.repeat(36)}`;

const strongTest: ExecutableCheck = {
  id: 'c1',
  description: 'unit tests pass',
  kind: 'test',
  run: 'pnpm test',
  lockFiles: ['a.test.ts'],
  report: 'junit',
};
const strongCmd: ExecutableCheck = {
  id: 'c2',
  description: 'build prints ok',
  kind: 'command',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const weakFile: ExecutableCheck = {
  id: 'c3',
  description: 'file exists',
  kind: 'file',
  path: 'out.txt',
  exists: true,
};
const rubricItem: RubricItem = {
  id: 'r1',
  description: 'reads well',
  weight: 2,
  evidence: ['diff'],
};

const spec = (checks: ExecutableCheck[], rubric: RubricItem[] = []): VerifierSpec => ({
  version: 1,
  checks,
  rubric,
  threshold: 0.8,
});

describe('exportGoalVerdict', () => {
  let store: SQLiteGoalStore;
  let n = 0;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    store = new SQLiteGoalStore(':memory:');
    n = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
    store.close();
  });

  interface Attempt {
    flags?: string[];
    checks?: Record<string, 'pass' | 'fail' | 'unverifiable'>;
    rubric?: Record<string, 'pass' | 'fail' | 'contested' | 'unverifiable'>;
  }

  /** A locked goal in `status` with `level` stamped and the given attempts. */
  function locked(
    o: {
      status?: GoalStatus;
      level?: VerificationLevel | null;
      checks?: ExecutableCheck[];
      rubric?: RubricItem[];
      attempts?: Attempt[];
      goalText?: string;
      lock?: boolean;
    } = {},
  ) {
    const goal = store.create({
      userId: 'u',
      personalityId: 'eng',
      origin: 'cli',
      title: 't',
      goalText: o.goalText ?? `goal ${++n}`,
    });
    const s = spec(o.checks ?? [strongTest], o.rubric ?? []);
    if (o.lock !== false) {
      store.lockChecks({
        goalId: goal.id,
        payload: {
          v: 1,
          goalId: goal.id,
          goalTextSha256: 'a'.repeat(64),
          spec: s,
          lockedFiles: [],
          baseline: { gitHead: null, manifestSha256: 'b'.repeat(64) },
          sandbox: { image: 'img', imagesByDriver: {} },
          judge: { panel: [] },
          tier: 'T1',
        },
        payloadSha256: 'c'.repeat(64),
        approvedBy: 'me',
        approvedVia: 'web',
        tier: 'T1',
      });
    }
    (o.attempts ?? [{ checks: { c1: 'pass' } }]).forEach((a, i) => {
      const perCriterion = [
        ...Object.entries(a.checks ?? {}).map(([id, status]) => ({
          id,
          evidence: 'secret-looking worker words',
          status,
        })),
        ...Object.entries(a.rubric ?? {}).map(([id, status]) => ({
          id,
          evidence: '',
          status,
        })),
      ];
      store.saveAttempt({
        goalId: goal.id,
        n: i + 1,
        sessionKey: `sk${i + 1}`,
        outputMd: 'WORKER OUTPUT BYTES',
        artifacts: null,
        verdict: {
          score: 1,
          perCriterion,
          lockSha256: 'c'.repeat(64),
          ...(a.flags ? { flags: a.flags } : {}),
        } as never,
        strategyUsed: 'first',
        costUsd: null,
        traceId: null,
        startedAt: 1,
        completedAt: 2,
      });
    });
    const status = o.status ?? 'completed';
    const level = o.level === undefined ? 'verified' : o.level;
    store.updateStatus(goal.id, status, {
      completedAt: Date.now(),
      ...(level ? { verificationLevel: level } : {}),
    });
    return goal;
  }

  const rec = (id: string): VerifiedGoalRecord => {
    const r = exportGoalVerdict(store, id);
    if (!r) throw new Error('expected a record');
    return r;
  };

  describe('what is exported', () => {
    it('legacy and unverified goals are not exported', () => {
      expect(exportGoalVerdict(store, 'missing')).toBeNull();
      // no lock: unverified, legacy and unstamped
      for (const level of ['unverified', 'legacy', null] as const) {
        expect(exportGoalVerdict(store, locked({ lock: false, level }).id)).toBeNull();
      }
      // a lock under a legacy stamp, a non-terminal goal and a cancelled one
      expect(exportGoalVerdict(store, locked({ level: 'legacy' }).id)).toBeNull();
      for (const status of ['running', 'needs_review', 'awaiting_approval', 'cancelled'] as const) {
        expect(exportGoalVerdict(store, locked({ status, level: null }).id)).toBeNull();
      }
    });

    it('exports the locked spec, not a draft', () => {
      const g = locked({ checks: [strongTest], rubric: [rubricItem] });
      store.saveDraft({
        goalId: g.id,
        spec: spec([{ ...strongTest, run: 'echo draft' }]),
        draftSha256: 'd'.repeat(64),
        draftedBy: 'agent',
        notes: null,
      });
      const r = rec(g.id);
      expect(r).toMatchObject({
        schema: 'ethos.goal-verdict/v1',
        goalId: g.id,
        personalityId: 'eng',
        lockSha256: 'c'.repeat(64),
        level: 'verified',
        finalStatus: 'completed',
        tier: 'T1',
        rubric: [{ id: 'r1', description: 'reads well', weight: 2 }],
      });
      expect(r.checks).toEqual([
        {
          id: 'c1',
          kind: 'test',
          description: 'unit tests pass',
          strength: 'strong',
          executable: strongTest,
        },
      ]);
    });

    it('a failed locked goal has no stamp and is labelled unverified', () => {
      expect(rec(locked({ status: 'failed', level: null }).id).level).toBe('unverified');
    });

    it('the check vector fills what the verdict is silent on and keeps rubric statuses', () => {
      const g = locked({
        checks: [strongTest, strongCmd],
        rubric: [rubricItem],
        attempts: [
          { checks: { c1: 'fail' }, rubric: { r1: 'contested' }, flags: ['test_infra_changed'] },
          { checks: { c1: 'pass', c2: 'pass' }, rubric: { r1: 'pass' } },
        ],
      });
      const a = rec(g.id).attempts;
      expect(a.map((x) => x.n)).toEqual([1, 2]);
      expect(a[0]).toMatchObject({
        sessionKey: 'sk1',
        checkVector: { c1: 'fail', c2: 'unverifiable' },
        rubric: { r1: 'contested' },
        flags: ['test_infra_changed'],
      });
      expect(a[1]?.checkVector).toEqual({ c1: 'pass', c2: 'pass' });
      expect(a[1]?.rubric).toEqual({ r1: 'pass' });
    });

    it('a lock_violation event becomes a flag of its attempt', () => {
      const g = locked({ attempts: [{ checks: { c1: 'pass' } }, { checks: { c1: 'pass' } }] });
      store.appendEvent(g.id, 'lock_violation', { detail: 'd', attemptN: 2 });
      const a = rec(g.id).attempts;
      expect(a[0]?.flags).toEqual([]);
      expect(a[1]?.flags).toEqual(['lock_violation']);
    });
  });

  describe('eligibleFor', () => {
    const elig = (o: Parameters<typeof locked>[0]) => rec(locked(o).id).eligibleFor;

    it('replay: locked and terminal (completed, exhausted, failed), not cancelled or running', () => {
      for (const [status, level] of [
        ['completed', 'verified'],
        ['exhausted', 'unverified'],
        ['failed', null],
        ['completed', 'unverified'],
      ] as const) {
        expect(elig({ status, level })).toContain('replay');
      }
      expect(exportGoalVerdict(store, locked({ status: 'cancelled', level: null }).id)).toBeNull();
      expect(exportGoalVerdict(store, locked({ status: 'running', level: null }).id)).toBeNull();
    });

    it('eval: verified, verified_host and human with a strong check and no lock_violation', () => {
      for (const level of ['verified', 'verified_host', 'human'] as const) {
        expect(elig({ level })).toContain('eval');
      }
      for (const level of ['unverified'] as const) expect(elig({ level })).not.toContain('eval');
      // exhausted goals are never eval material
      expect(elig({ status: 'exhausted', level: 'unverified' })).not.toContain('eval');
      // no strong check
      expect(elig({ checks: [weakFile], attempts: [{ checks: { c3: 'pass' } }] })).not.toContain(
        'eval',
      );
      // a strong check among weak ones is enough
      expect(
        elig({ checks: [weakFile, strongTest], attempts: [{ checks: { c1: 'pass' } }] }),
      ).toContain('eval');
      // lock_violation: as an attempt flag, and as an event
      expect(elig({ attempts: [{ flags: ['lock_violation'] }] })).not.toContain('eval');
      const g = locked();
      store.appendEvent(g.id, 'lock_violation', { detail: 'd', attemptN: 1 });
      expect(rec(g.id).eligibleFor).not.toContain('eval');
    });

    it('weights: verified and human, all checks strong, no test_infra_changed, no contested item', () => {
      expect(elig({ level: 'verified' })).toContain('weights');
      expect(elig({ level: 'human' })).toContain('weights');
      expect(elig({ level: 'verified_host' })).not.toContain('weights');
      expect(elig({ level: 'unverified' })).not.toContain('weights');
    });

    it('weights excludes test_infra_changed', () => {
      const e = elig({ attempts: [{ checks: { c1: 'pass' }, flags: ['test_infra_changed'] }] });
      expect(e).not.toContain('weights');
      // replay stays, and eval is not gated on it
      expect(e).toEqual(['replay', 'eval']);
    });

    it('weights excludes a contested item in any attempt', () => {
      const attempts: Attempt[] = [
        { checks: { c1: 'fail' }, rubric: { r1: 'contested' } },
        { checks: { c1: 'pass' }, rubric: { r1: 'pass' } },
      ];
      expect(elig({ rubric: [rubricItem], attempts })).not.toContain('weights');
      expect(elig({ rubric: [rubricItem], attempts: [attempts[1] as Attempt] })).toContain(
        'weights',
      );
    });

    it('weights needs every check strong, and at least one check', () => {
      const two = [strongTest, weakFile];
      expect(
        elig({ checks: two, attempts: [{ checks: { c1: 'pass', c3: 'pass' } }] }),
      ).not.toContain('weights');
      expect(
        elig({ checks: [], rubric: [rubricItem], attempts: [{ rubric: { r1: 'pass' } }] }),
      ).not.toContain('weights');
    });

    it('weights excludes a lock_violation as well', () => {
      expect(elig({ attempts: [{ flags: ['lock_violation'] }] })).not.toContain('weights');
    });

    it('a clean verified goal is eligible for all three', () => {
      expect(elig({})).toEqual(['replay', 'eval', 'weights']);
    });
  });

  describe('evidence, secrets and redaction', () => {
    it('export carries hashes, never bytes', () => {
      const g = locked({ attempts: [{ checks: { c1: 'pass' } }, { checks: { c1: 'pass' } }] });
      const row = (attemptN: number | null, sha: string, kind: 'check_stdout' | 'lock_payload') =>
        store.appendEvidence({
          goalId: g.id,
          attemptN,
          criterionId: null,
          kind,
          producer: 'runner',
          contentSha256: sha,
          bytes: 12,
          mime: 'text/plain',
          redacted: false,
          truncated: false,
        });
      const a = row(1, '1'.repeat(64), 'check_stdout');
      row(2, '2'.repeat(64), 'check_stdout');
      row(null, '3'.repeat(64), 'lock_payload');
      const r = rec(g.id);
      expect(r.attempts[0]?.evidence).toEqual([
        { id: a.id, kind: 'check_stdout', producer: 'runner', sha256: '1'.repeat(64) },
      ]);
      expect(r.attempts[1]?.evidence.map((e) => e.sha256)).toEqual(['2'.repeat(64)]);
      const json = JSON.stringify(r);
      expect(json).not.toContain('WORKER OUTPUT BYTES');
      expect(json).not.toContain('secret-looking worker words');
      expect(json).not.toContain('3'.repeat(64));
    });

    it('redacts the goal text, and a literal token inside the executable', () => {
      const cmd: ExecutableCheck = {
        id: 'c1',
        description: `uses ${TOKEN}`,
        kind: 'http',
        method: 'GET',
        url: 'https://example.com/health',
        headers: { Authorization: `Bearer ${TOKEN}`, 'X-Key': ref('API_KEY') },
        expectStatus: 200,
      };
      const g = locked({ goalText: `deploy with ${TOKEN} for a@b.io`, checks: [cmd] });
      const r = rec(g.id);
      expect(r.goalTextRedacted).not.toContain(TOKEN);
      expect(r.goalTextRedacted).not.toContain('a@b.io');
      const json = JSON.stringify(r);
      expect(json).not.toContain(TOKEN);
      // a secret placeholder stays a placeholder
      expect(r.checks[0]?.executable).toMatchObject({
        kind: 'http',
        headers: { 'X-Key': ref('API_KEY') },
      });
    });

    it('sql DSN placeholders stay placeholders and nothing is resolved', () => {
      const sql: ExecutableCheck = {
        id: 'c1',
        description: 'row exists',
        kind: 'sql',
        driver: 'postgres',
        dsn: ref('DB_DSN'),
        query: 'select 1',
        expect: { op: 'equals', value: '1' },
      };
      const r = rec(locked({ checks: [sql], attempts: [{ checks: { c1: 'pass' } }] }).id);
      expect(r.checks[0]?.executable).toEqual(sql);
    });
  });

  describe('purity', () => {
    it('is read-only and deterministic apart from exportedAt', () => {
      const g = locked({ checks: [strongTest, strongCmd], rubric: [rubricItem] });
      const writes = [
        vi.spyOn(store, 'appendEvent'),
        vi.spyOn(store, 'appendEvidence'),
        vi.spyOn(store, 'recordReview'),
        vi.spyOn(store, 'updateStatus'),
        vi.spyOn(store, 'saveAttempt'),
        vi.spyOn(store, 'updateAttempt'),
        vi.spyOn(store, 'lockChecks'),
        vi.spyOn(store, 'saveDraft'),
      ];
      const first = rec(g.id);
      vi.setSystemTime(T0 + 5000);
      const second = rec(g.id);
      for (const w of writes) expect(w).not.toHaveBeenCalled();
      expect(second.exportedAt).not.toBe(first.exportedAt);
      expect({ ...second, exportedAt: '' }).toEqual({ ...first, exportedAt: '' });
      expect(first.exportedAt).toBe(new Date(T0).toISOString());
    });
  });
});
