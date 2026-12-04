import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import type { ApprovalTier, GoalCheckLock, LockPayload, VerifierSpec } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { GoalAlreadyLockedError, SQLiteGoalStore } from '../index';

const spec: VerifierSpec = {
  version: 1,
  checks: [
    {
      id: 'c1',
      description: 'file exists',
      kind: 'file',
      path: 'out.txt',
      exists: true,
    },
  ],
  rubric: [],
  threshold: 1,
};

function payload(goalId: string, tier: ApprovalTier = 'T1'): LockPayload {
  return {
    v: 1,
    goalId,
    goalTextSha256: 'a'.repeat(64),
    spec,
    lockedFiles: [],
    baseline: { gitHead: null, manifestSha256: 'b'.repeat(64) },
    sandbox: { image: 'img@sha256:x', imagesByDriver: {} },
    judge: { panel: [] },
    tier,
  };
}

function lockInput(goalId: string): Omit<GoalCheckLock, 'approvedAt'> {
  return {
    goalId,
    payload: payload(goalId),
    payloadSha256: 'c'.repeat(64),
    approvedBy: 'mitesh',
    approvedVia: 'web',
    tier: 'T1',
  };
}

function newGoal(store: SQLiteGoalStore, extra: Record<string, unknown> = {}) {
  return store.create({
    userId: 'u',
    personalityId: 'p',
    origin: 'cli',
    title: 't',
    goalText: 'g',
    ...extra,
  });
}

describe('SQLiteGoalStore — verification store', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('tables are STRICT', () => {
    const store = new SQLiteGoalStore(':memory:');
    // biome-ignore lint/suspicious/noExplicitAny: test reaches the private handle
    const db = (store as any).db as Database.Database;
    const rows = db.pragma('table_list') as Array<{ name: string; strict: number }>;
    for (const name of ['goal_check_drafts', 'goal_check_locks', 'goal_evidence', 'goal_reviews']) {
      expect(rows.find((r) => r.name === name)?.strict, name).toBe(1);
    }
  });

  it('drafts revision monotonically', () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = newGoal(store);
    expect(store.latestDraft(g.id)).toBeNull();
    const d1 = store.saveDraft({
      goalId: g.id,
      spec,
      draftSha256: 'h1',
      draftedBy: 'agent',
      notes: null,
    });
    const d2 = store.saveDraft({
      goalId: g.id,
      spec,
      draftSha256: 'h2',
      draftedBy: 'operator',
      notes: 'tweak',
    });
    expect([d1.rev, d2.rev]).toEqual([1, 2]);
    expect(store.latestDraft(g.id)).toMatchObject({ rev: 2, draftSha256: 'h2', notes: 'tweak' });
    expect(store.latestDraft(g.id)?.spec).toEqual(spec);
    // Another goal starts at 1.
    const other = newGoal(store);
    expect(
      store.saveDraft({
        goalId: other.id,
        spec,
        draftSha256: 'h',
        draftedBy: 'agent',
        notes: null,
      }).rev,
    ).toBe(1);
  });

  it('R1 lock is write-once', () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = newGoal(store);
    const lock = store.lockChecks(lockInput(g.id));
    expect(lock.approvedAt).toBeGreaterThan(0);
    expect(store.getLock(g.id)).toEqual(lock);
    expect(() => store.lockChecks(lockInput(g.id))).toThrow(GoalAlreadyLockedError);

    // biome-ignore lint/suspicious/noExplicitAny: test reaches the private handle
    const db = (store as any).db as Database.Database;
    expect(() => db.exec(`UPDATE goal_check_locks SET approved_by = 'x'`)).toThrow(/immutable/);
    expect(() => db.exec('DELETE FROM goal_check_locks')).toThrow(/immutable/);
    expect(store.getLock(g.id)?.approvedBy).toBe('mitesh');
    // The refused second call appended no second event.
    expect(store.getEvents(g.id).filter((e) => e.eventType === 'checks_locked')).toHaveLength(1);
  });

  it('lockChecks appends checks_locked in the same transaction', () => {
    dir = mkdtempSync(join(tmpdir(), 'goal-store-lock-'));
    const path = join(dir, 'goals.db');
    const store = new SQLiteGoalStore(path);
    const g = newGoal(store);

    // Fail the event append after the lock row has been inserted.
    const raw = new Database(path);
    raw.exec(`CREATE TRIGGER fail_locked_event BEFORE INSERT ON goal_events
      WHEN NEW.event_type = 'checks_locked'
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
    expect(() => store.lockChecks(lockInput(g.id))).toThrow(/injected failure/);
    expect(store.getLock(g.id)).toBeNull();
    expect(store.getEvents(g.id).some((e) => e.eventType === 'checks_locked')).toBe(false);

    // Without the failure the same call succeeds and both rows exist.
    raw.exec('DROP TRIGGER fail_locked_event');
    raw.close();
    store.lockChecks(lockInput(g.id));
    const ev = store.getEvents(g.id).find((e) => e.eventType === 'checks_locked');
    expect(ev?.payload).toEqual({
      sha256: 'c'.repeat(64),
      approvedBy: 'mitesh',
      via: 'web',
      tier: 'T1',
    });
    store.close();
  });

  it('evidence ordering ties on rowid and filters', () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = newGoal(store);
    const base = {
      goalId: g.id,
      kind: 'check_stdout' as const,
      producer: 'runner' as const,
      contentSha256: 'd'.repeat(64),
      bytes: 3,
      mime: 'text/plain',
      redacted: false,
      truncated: false,
    };
    const a = store.appendEvidence({ ...base, attemptN: 1, criterionId: 'c1' });
    const b = store.appendEvidence({ ...base, attemptN: 1, criterionId: 'c2', truncated: true });
    const c = store.appendEvidence({ ...base, attemptN: 2, criterionId: 'c1', redacted: true });
    expect(new Set([a.id, b.id, c.id]).size).toBe(3);
    expect(a.purgedAt).toBeNull();

    // Force identical created_at so only rowid can order them.
    // biome-ignore lint/suspicious/noExplicitAny: test reaches the private handle
    const db = (store as any).db as Database.Database;
    db.exec('UPDATE goal_evidence SET created_at = 1000');
    expect(store.listEvidence(g.id).map((e) => e.id)).toEqual([a.id, b.id, c.id]);
    expect(store.listEvidence(g.id, { attemptN: 1 }).map((e) => e.id)).toEqual([a.id, b.id]);
    expect(store.listEvidence(g.id, { criterionId: 'c1' }).map((e) => e.id)).toEqual([a.id, c.id]);
    expect(store.listEvidence(g.id, { attemptN: 2, criterionId: 'c1' }).map((e) => e.id)).toEqual([
      c.id,
    ]);
    expect(store.listEvidence(g.id)[1]?.truncated).toBe(true);
    expect(store.listEvidence(g.id)[2]?.redacted).toBe(true);

    store.markEvidencePurged([a.id, c.id], 5000);
    expect(store.listEvidence(g.id).map((e) => e.purgedAt)).toEqual([5000, null, 5000]);
    store.markEvidencePurged([], 9);
  });

  it('records and lists reviews in decision order', () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = newGoal(store);
    store.recordReview(g.id, null, {
      kind: 'approve_checks',
      note: 'ok',
      decidedBy: 'mitesh',
      via: 'web',
    });
    store.recordReview(g.id, 2, { kind: 'accept', note: 'good', decidedBy: 'mitesh', via: 'cli' });
    const reviews = store.listReviews(g.id);
    expect(reviews.map((r) => r.kind)).toEqual(['approve_checks', 'accept']);
    expect(reviews[0]).toMatchObject({ attemptN: null, note: 'ok', via: 'web' });
    expect(reviews[1]).toMatchObject({ attemptN: 2, decidedBy: 'mitesh', via: 'cli' });
    expect(reviews[1]?.at).toBeGreaterThan(0);
  });

  it('create persists verify and a creator verifierSpec as draft rev 1', () => {
    const store = new SQLiteGoalStore(':memory:');
    expect(newGoal(store).verify).toBeNull();
    expect(newGoal(store, { verify: true }).verify).toBe(true);
    expect(newGoal(store, { verify: false }).verify).toBe(false);
    expect(store.list().map((g) => g.verify)).toHaveLength(3);

    const g = newGoal(store, { verifierSpec: spec });
    const draft = store.latestDraft(g.id);
    expect(draft).toMatchObject({ rev: 1, draftedBy: 'creator' });
    // Keys sorted, no whitespace: must equal goal-verifier's canonicalJson (pinned in B2).
    const canonical = JSON.stringify(
      JSON.parse(JSON.stringify(spec), (_k, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
          : v,
      ),
    );
    expect(draft?.draftSha256).toBe(createHash('sha256').update(canonical).digest('hex'));
  });

  it('draft hash matches goal-verifier canonicalJson (golden hash)', () => {
    // Same literal and hex as the mirror test in
    // extensions/goal-verifier/src/__tests__/canonical.test.ts (canonicalJson there
    // mirrors stableStringify in ../index.ts). Includes an NFD string and nested arrays.
    const golden: unknown = {
      version: 1,
      threshold: 0.8,
      rubric: [
        {
          id: 'r1',
          description: 'cafe\u0301 \u00e9 \u4e2d',
          weight: 1.5,
          evidence: ['diff', 'files:a/b'],
        },
      ],
      checks: [
        {
          id: 'c1',
          kind: 'http',
          description: 'x',
          method: 'GET',
          url: 'https://e.com',
          expectStatus: [200, 201],
          timeoutSec: 30,
          requiredNested: [[1, [2, 'e\u0301']], []],
          skipped: undefined,
        },
      ],
    };
    const store = new SQLiteGoalStore(':memory:');
    const g = newGoal(store, { verifierSpec: golden });
    expect(store.latestDraft(g.id)?.draftSha256).toBe(
      '044bb25f62fd19dc5a084b0897ceaa5476118a4cb07841ba5157e8174eda2e36',
    );
  });

  it('create with verifierSpec is atomic: a failing draft insert leaves no goal', () => {
    dir = mkdtempSync(join(tmpdir(), 'goal-store-create-'));
    const path = join(dir, 'goals.db');
    const store = new SQLiteGoalStore(path);
    const raw = new Database(path);
    raw.exec(`CREATE TRIGGER fail_draft BEFORE INSERT ON goal_check_drafts
      BEGIN SELECT RAISE(ABORT, 'injected draft failure'); END;`);
    expect(() => newGoal(store, { verifierSpec: spec })).toThrow(/injected draft failure/);
    expect(store.list()).toEqual([]);
    raw.close();
    store.close();
  });

  it('create refuses a non-finite number in verifierSpec and writes nothing', () => {
    const store = new SQLiteGoalStore(':memory:');
    expect(() => newGoal(store, { verifierSpec: { ...spec, threshold: Number.NaN } })).toThrow(
      /non-finite/,
    );
    expect(() =>
      newGoal(store, { verifierSpec: { ...spec, threshold: Number.POSITIVE_INFINITY } }),
    ).toThrow(/non-finite/);
    expect(store.list()).toEqual([]);
  });

  it('listLockedGoalIds can restrict to non-terminal goals', () => {
    const store = new SQLiteGoalStore(':memory:');
    const live = newGoal(store);
    const done = newGoal(store);
    newGoal(store); // never locked
    store.lockChecks(lockInput(live.id));
    store.lockChecks(lockInput(done.id));
    store.updateStatus(done.id, 'completed');
    expect(store.listLockedGoalIds().sort()).toEqual([live.id, done.id].sort());
    expect(store.listLockedGoalIds({ nonTerminalOnly: true })).toEqual([live.id]);
  });

  it('existing v6 db opens and gains tables without a user_version bump', () => {
    dir = mkdtempSync(join(tmpdir(), 'goal-store-v6-'));
    const path = join(dir, 'goals.db');
    const first = new SQLiteGoalStore(path);
    const g = newGoal(first);
    first.close();

    const raw = new Database(path);
    raw.exec(`DROP TABLE goal_reviews; DROP TABLE goal_evidence; DROP TABLE goal_check_drafts;
      DROP TRIGGER goal_check_locks_no_update; DROP TRIGGER goal_check_locks_no_delete;
      DROP TABLE goal_check_locks;`);
    raw.exec('ALTER TABLE goals DROP COLUMN verify');
    raw.pragma('user_version = 6');
    raw.close();

    const store = new SQLiteGoalStore(path);
    expect(store.get(g.id)?.verify).toBeNull();
    expect(store.latestDraft(g.id)).toBeNull();
    store.lockChecks(lockInput(g.id));
    store.close();

    const check = new Database(path);
    const version = (check.pragma('user_version') as Array<{ user_version: number }>)[0]
      ?.user_version;
    check.close();
    expect(version).toBe(6);
  });
});
