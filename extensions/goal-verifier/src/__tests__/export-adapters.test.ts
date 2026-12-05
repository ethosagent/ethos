import type { OutcomeSignal } from '@ethosagent/experience';
import type { ExecutableCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  toGoalCaseTask,
  type VerifiedGoalRecord,
  type VerifierOutcomeSignal,
  verifierOutcomeSignal,
} from '../export';

// G1: the flywheel adapters (toGoalCaseTask, verifierOutcomeSignal); the export itself is in export.test.ts.

const T0 = Date.parse('2026-03-01T00:00:00Z');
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
// A secret reference, written so the lint rule against `${` in plain strings stays quiet.
const ref = (name: string): `\${secrets:${string}}` => `\${secrets:${name}}`;

describe('flywheel adapters', () => {
  const base: VerifiedGoalRecord = {
    schema: 'ethos.goal-verdict/v1',
    goalId: 'g1',
    personalityId: 'eng',
    goalTextRedacted: 'ship the thing',
    lockSha256: 'c'.repeat(64),
    level: 'verified',
    finalStatus: 'completed',
    tier: 'T1',
    checks: [],
    rubric: [],
    attempts: [],
    eligibleFor: ['replay'],
    exportedAt: new Date(T0).toISOString(),
  };
  const chk = (executable: ExecutableCheck) => ({
    id: executable.id,
    kind: executable.kind,
    description: executable.description,
    strength: 'strong' as const,
    executable,
  });

  it('toGoalCaseTask drops secrets refs and sql/http internals', () => {
    const http: ExecutableCheck = {
      id: 'h',
      description: 'api is up',
      kind: 'http',
      method: 'POST',
      url: 'https://internal.example/x',
      headers: { A: ref('TOKEN') },
      body: 'payload',
      expectStatus: 200,
    };
    const sql: ExecutableCheck = {
      id: 's',
      description: 'row written',
      kind: 'sql',
      driver: 'postgres',
      dsn: ref('DB_DSN'),
      query: 'select secret_col from t',
      expect: { op: 'equals', value: '1' },
    };
    const file: ExecutableCheck = { ...weakFile, id: 'f' };
    const task = toGoalCaseTask({
      ...base,
      checks: [chk(strongTest), chk(strongCmd), chk(http), chk(sql), chk(file)],
      rubric: [{ id: 'r1', description: 'reads well', weight: 2 }],
    });
    expect(task).toEqual({
      id: 'g1',
      goalText: 'ship the thing',
      checks: [
        { description: 'unit tests pass', command: 'pnpm test' },
        { description: 'build prints ok', command: 'pnpm build' },
        { description: 'api is up' },
        { description: 'row written' },
        { description: 'file exists' },
      ],
      rubric: [{ description: 'reads well' }],
    });
    const json = JSON.stringify(task);
    for (const leak of ['secrets:', 'internal.example', 'secret_col', 'payload']) {
      expect(json).not.toContain(leak);
    }
  });

  describe('verifierOutcomeSignal', () => {
    const sig = (over: Partial<VerifiedGoalRecord>) => verifierOutcomeSignal({ ...base, ...over });

    it('confidence by level on completed goals', () => {
      for (const [level, confidence] of [
        ['verified', 0.95],
        ['verified_host', 0.85],
        ['human', 0.9],
      ] as const) {
        expect(sig({ level })).toMatchObject({
          source: 'verifier',
          polarity: 'success',
          confidence,
        });
      }
    });

    it('an exhausted locked goal with a failed check is a failure at 0.9, whatever the stamp', () => {
      const attempts = [
        {
          n: 1,
          sessionKey: 's',
          checkVector: { c1: 'fail' as const },
          rubric: {},
          flags: [],
          evidence: [],
        },
      ];
      for (const level of ['unverified', 'verified'] as const) {
        expect(sig({ finalStatus: 'exhausted', level, attempts })).toMatchObject({
          source: 'verifier',
          polarity: 'failure',
          confidence: 0.9,
        });
      }
    });

    it('is null without a verifier verdict: unverified completion, failed goal', () => {
      expect(sig({ level: 'unverified' })).toBeNull();
      expect(sig({ finalStatus: 'failed', level: 'unverified' })).toBeNull();
    });

    it('the evidence line names the lock and level but no goal text', () => {
      const s = sig({});
      expect(s?.evidence).toContain('c'.repeat(12));
      expect(s?.evidence).toContain('verified');
      expect(s?.evidence).not.toContain('ship the thing');
    });
  });
});

// The flywheel's `OutcomeSignal` (extensions/experience/src/types.ts) is the verifier fragment plus the session
// fields; this fails to compile (pnpm typecheck) if the fragment drifts from it.
describe('VerifierOutcomeSignal vs the flywheel OutcomeSignal', () => {
  it('is assignable once the session fields are added', () => {
    const frag: VerifierOutcomeSignal = {
      source: 'verifier',
      polarity: 'failure',
      confidence: 0.9,
      evidence: 'e',
    };
    const full: OutcomeSignal = {
      ...frag,
      sessionId: 's',
      messageId: null,
      observedAt: new Date(T0).toISOString(),
    };
    expect(full.source).toBe('verifier');
  });
});
