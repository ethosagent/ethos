import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { EXPERIENCE_DB_RELATIVE, experienceDbPath, labelId, SQLiteExperienceStore } from '../store';
import type { CounterUpdate, LessonExposure, OutcomeLabel, SessionOutcomeRow } from '../types';

const dirs: string[] = [];
const open: SQLiteExperienceStore[] = [];
function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'experience-store-'));
  dirs.push(dir);
  return join(dir, 'experience.db');
}
function store(path = ':memory:'): SQLiteExperienceStore {
  const s = new SQLiteExperienceStore(path);
  open.push(s);
  return s;
}
afterEach(() => {
  for (const s of open.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function label(over: Partial<OutcomeLabel> & { messageId: string | null }): OutcomeLabel {
  const base = {
    source: 'correction' as const,
    sessionId: 's1',
    polarity: 'failure' as const,
    confidence: 0.7,
    evidence: 'no, use npm',
    observedAt: '2026-12-01T10:00:00.000Z',
  };
  const merged = { ...base, ...over };
  return {
    sessionKey: 'cli:proj',
    personalityId: 'sage',
    labelledAt: '2026-12-02T03:00:00.000Z',
    reversed: false,
    ...merged,
    id: over.id ?? labelId(merged),
  };
}

function outcome(
  over: Partial<Omit<SessionOutcomeRow, 'caseIds' | 'reflectedAt' | 'candidateId'>> = {},
): Omit<SessionOutcomeRow, 'caseIds' | 'reflectedAt' | 'candidateId'> {
  return {
    sessionId: 's1',
    personalityId: 'sage',
    outcome: 'failure',
    confidence: 0.7,
    labelCount: 1,
    windowEnd: '2026-12-01T11:00:00.000Z',
    updatedAt: '2026-12-02T03:00:00.000Z',
    ...over,
  };
}

const SETTLED = '2026-12-02T00:00:00.000Z';
const NIGHT = '2026-12-02T03:00:00.000Z';

function exposure(over: Partial<Omit<LessonExposure, 'id'>> = {}): Omit<LessonExposure, 'id'> {
  return {
    sessionId: 's1',
    personalityId: 'sage',
    lessonIds: ['L1'],
    exposedAt: '2026-12-01T10:00:00.000Z',
    ...over,
  };
}

function counts(
  exposureId: string,
  as: CounterUpdate['as'],
  over: Partial<CounterUpdate> = {},
): CounterUpdate {
  return { exposureId, personalityId: 'sage', lessonIds: ['L1'], as, at: NIGHT, ...over };
}

function seed(
  s: SQLiteExperienceStore,
  sessionId: string,
  over: Partial<Omit<SessionOutcomeRow, 'caseIds' | 'reflectedAt' | 'candidateId'>> = {},
): void {
  s.replaceSessionLabels(sessionId, [], outcome({ sessionId, ...over }));
}

describe('SQLiteExperienceStore', () => {
  it('names the database under learning/', () => {
    expect(EXPERIENCE_DB_RELATIVE).toBe('learning/experience.db');
    expect(experienceDbPath('/data')).toBe(join('/data', 'learning', 'experience.db'));
  });

  it('close is idempotent', () => {
    const s = store();
    s.close();
    expect(() => s.close()).not.toThrow();
  });

  it('tables are STRICT', () => {
    const path = tmpDb();
    store(path);
    const raw = new Database(path);
    const rows = raw
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as Array<{ name: string; sql: string }>;
    raw.close();
    expect(rows.map((r) => r.name).sort()).toEqual([
      'feedback_events',
      'lesson_exposures',
      'lesson_stats',
      'outcome_labels',
      'session_outcomes',
    ]);
    for (const r of rows) expect(r.sql, r.name).toMatch(/\) STRICT/);
  });

  it('durability posture: synchronous NORMAL on a WAL database', () => {
    // NORMAL on purpose (.claude/rules/sqlite-durability.md): labels are recomputed from
    // sessions.db every night, and a lost exposure under-counts by one.
    const path = tmpDb();
    store(path);
    // synchronous is per-connection, so assert it on the store's own handle.
    const s = store(path);
    expect(s.database.pragma('synchronous')).toEqual([{ synchronous: 1 }]);
    expect(s.database.pragma('journal_mode')).toEqual([{ journal_mode: 'wal' }]);
  });

  it('replaceSessionLabels is one transaction and keeps reflected_at', () => {
    const s = store();
    s.replaceSessionLabels(
      's1',
      [label({ messageId: 'm1' }), label({ messageId: 'm2', observedAt: '2026-12-01T10:05:00Z' })],
      outcome(),
    );
    s.markMined('s1', ['case-a']);
    s.markReflected('s1', 'cand-1', '2026-12-02T04:00:00.000Z');

    const second = [label({ messageId: 'm3', polarity: 'success', source: 'approval' })];
    s.replaceSessionLabels('s1', second, outcome({ outcome: 'recovered', labelCount: 1 }));

    expect(s.labelsFor('s1').map((l) => l.id)).toEqual(second.map((l) => l.id));
    const [row] = s.sessionOutcomes({ personalityId: 'sage' });
    expect(row?.outcome).toBe('recovered');
    expect(row?.reflectedAt).toBe('2026-12-02T04:00:00.000Z');
    expect(row?.candidateId).toBe('cand-1');
    expect(row?.caseIds).toEqual(['case-a']);
  });

  it('replaceSessionLabels rolls back when a label is invalid', () => {
    const s = store();
    s.replaceSessionLabels('s1', [label({ messageId: 'm1' })], outcome());
    const bad = label({ messageId: 'm2', confidence: 2 });
    expect(() => s.replaceSessionLabels('s1', [bad], outcome({ labelCount: 9 }))).toThrow();
    expect(s.labelsFor('s1')).toHaveLength(1);
    expect(s.sessionOutcomes({ personalityId: 'sage' })[0]?.labelCount).toBe(1);
  });

  it('labels round-trip including correctionKey and reversed', () => {
    const s = store();
    const l = label({ messageId: 'm1', correctionKey: 'use-npm', reversed: true });
    s.replaceSessionLabels(
      's1',
      [l, label({ messageId: null, source: 'goal_verdict' })],
      outcome(),
    );
    const back = s.labelsFor('s1');
    expect(back[0]).toEqual(l);
    expect(back[1]?.messageId).toBeNull();
    expect(back[1]?.correctionKey).toBeUndefined();
  });

  it('labelId is a stable 16 hex digest of source|session|message|observedAt', () => {
    const base = {
      source: 'correction' as const,
      sessionId: 's1',
      messageId: 'm1',
      observedAt: 't',
    };
    const a = labelId(base);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).toBe(labelId({ ...base }));
    expect(a).not.toBe(labelId({ ...base, source: 'approval' }));
  });

  it('replaceSessionLabels rejects a duplicate label id and rolls back', () => {
    const s = store();
    s.replaceSessionLabels('s1', [label({ messageId: 'm1' })], outcome());
    const dup = label({ messageId: 'm2' });
    expect(() =>
      s.replaceSessionLabels('s1', [dup, { ...dup }], outcome({ labelCount: 9 })),
    ).toThrow();
    expect(s.labelsFor('s1').map((l) => l.messageId)).toEqual(['m1']);
  });

  it('replaceSessionLabels rejects a label for another session', () => {
    const s = store();
    expect(() =>
      s.replaceSessionLabels('s1', [label({ sessionId: 's2', messageId: 'm1' })], outcome()),
    ).toThrow(/s2/);
    expect(s.labelsFor('s1')).toEqual([]);
    expect(s.sessionOutcomes({ personalityId: 'sage' })).toEqual([]);
  });

  it('timestamps are normalised so `:00Z` and `:00.500Z` order correctly', () => {
    const s = store();
    s.replaceSessionLabels(
      's1',
      [
        label({ messageId: 'm2', observedAt: '2026-12-01T10:00:00.500Z' }),
        label({ messageId: 'm1', observedAt: '2026-12-01T10:00:00Z' }),
      ],
      outcome({ labelCount: 2 }),
    );
    // Raw strings would sort '...00.500Z' before '...00Z' ('.' < 'Z').
    expect(s.labelsFor('s1').map((l) => l.messageId)).toEqual(['m1', 'm2']);
    expect(s.labelsFor('s1')[0]?.observedAt).toBe('2026-12-01T10:00:00.000Z');
    // A range bound in the short form still includes the .500 label and excludes earlier ones.
    s.recordExposure(exposure({ exposedAt: '2026-12-01T10:00:00.500Z' }));
    expect(s.uncountedExposures('sage', '2026-12-01T10:00:00Z', 10)).toEqual([]);
    expect(s.uncountedExposures('sage', '2026-12-01T10:00:01Z', 10)).toHaveLength(1);
  });

  it('sessionOutcomes filters by outcome, unreflected and limit', () => {
    const s = store();
    seed(s, 'a', { outcome: 'failure' });
    seed(s, 'b', { outcome: 'success' });
    seed(s, 'c', { personalityId: 'other' });
    s.markReflected('a', null, '2026-12-02T04:00:00.000Z');
    expect(s.sessionOutcomes({ personalityId: 'sage' }).map((r) => r.sessionId)).toEqual([
      'a',
      'b',
    ]);
    expect(
      s.sessionOutcomes({ personalityId: 'sage', outcomes: ['success'] }).map((r) => r.sessionId),
    ).toEqual(['b']);
    expect(
      s.sessionOutcomes({ personalityId: 'sage', unreflected: true }).map((r) => r.sessionId),
    ).toEqual(['b']);
    expect(s.sessionOutcomes({ personalityId: 'sage', limit: 1 })).toHaveLength(1);
  });

  it('latestFeedback: cleared removes the message; ties break on rowid', () => {
    const s = store();
    const at = () => Date.parse('2026-12-01T10:00:00.000Z');
    const base = { sessionId: 's1', personalityId: 'sage', surface: 'web' as const };
    s.recordFeedback({ ...base, messageId: 'm1', rating: 'down' }, at);
    s.recordFeedback({ ...base, messageId: 'm1', rating: 'up', note: 'actually fine' }, at);
    s.recordFeedback({ ...base, messageId: 'm2', rating: 'up' }, at);
    s.recordFeedback({ ...base, messageId: 'm2', rating: 'cleared' }, at);

    const latest = s.latestFeedback('s1');
    expect(latest.map((f) => [f.messageId, f.rating])).toEqual([['m1', 'up']]);
    expect(latest[0]?.note).toBe('actually fine');
    expect(latest[0]?.createdAt).toBe('2026-12-01T10:00:00.000Z');
    expect(s.latestFeedback('other')).toEqual([]);
  });

  it('exposures are counted once per exposure (R3 applyCounts is idempotent per exposure)', () => {
    const s = store();
    s.recordExposure(exposure({ lessonIds: ['L1', 'L2'] }));
    s.recordExposure(exposure({ sessionId: 's2', exposedAt: '2026-12-03T10:00:00.000Z' }));
    const settled = s.uncountedExposures('sage', SETTLED, 10);
    expect(settled).toHaveLength(1);
    expect(settled[0]?.lessonIds).toEqual(['L1', 'L2']);

    const update = counts(settled[0]?.id ?? '', 'success', { lessonIds: ['L1', 'L2'] });
    expect(s.applyCounts([update])).toEqual({ applied: 1 });
    expect(s.applyCounts([update])).toEqual({ applied: 0 });
    const stats = s.stats('sage');
    expect(stats.map((x) => [x.lessonId, x.helpful, x.harmful, x.exposures])).toEqual([
      ['L1', 1, 0, 1],
      ['L2', 1, 0, 1],
    ]);
    expect(stats[0]?.lastUsedAt).toBe(NIGHT);
    expect(s.uncountedExposures('sage', SETTLED, 10)).toEqual([]);
  });

  it('applyCounts: failure bumps harmful, skipped only exposures (M14)', () => {
    const s = store();
    s.recordExposure(exposure({ sessionId: 's1' }));
    s.recordExposure(exposure({ sessionId: 's2' }));
    const [a, b] = s.uncountedExposures('sage', SETTLED, 10);
    s.applyCounts([counts(a?.id ?? '', 'failure'), counts(b?.id ?? '', 'skipped')]);
    const [st] = s.stats('sage');
    expect([st?.helpful, st?.harmful, st?.exposures]).toEqual([0, 1, 2]);
  });

  it('applyCounts never counts another personality’s exposure', () => {
    const s = store();
    s.recordExposure(exposure({ personalityId: 'other' }));
    const [e] = s.uncountedExposures('other', SETTLED, 10);
    expect(s.applyCounts([counts(e?.id ?? '', 'success', { personalityId: 'sage' })])).toEqual({
      applied: 0,
    });
    expect(s.stats('sage')).toEqual([]);
    expect(s.uncountedExposures('other', SETTLED, 10)).toHaveLength(1);
  });

  it('retiredIds reflects setRetired both ways', () => {
    const s = store();
    expect(s.retiredIds('sage').size).toBe(0);
    const base = { personalityId: 'sage', lessonId: 'L1', actor: 'curator' };
    s.setRetired({ ...base, retired: true, reason: 'harmful', at: '2026-12-02T03:00:00.000Z' });
    expect([...s.retiredIds('sage')]).toEqual(['L1']);
    expect(s.retiredIds('other').size).toBe(0);
    const [st] = s.stats('sage');
    expect([st?.retiredAt, st?.retiredReason]).toEqual(['2026-12-02T03:00:00.000Z', 'harmful']);
    s.setRetired({ ...base, retired: false, reason: 'restored', at: '2026-12-03T03:00:00.000Z' });
    expect(s.retiredIds('sage').size).toBe(0);
    expect(s.stats('sage')[0]?.retiredAt).toBeNull();
  });

  it('corrections lists correction labels since a date with evidence and reversed', () => {
    const s = store();
    s.replaceSessionLabels(
      's1',
      [
        label({ messageId: 'm1', correctionKey: 'use-npm', reversed: true }),
        label({ messageId: 'm2', correctionKey: 'be-brief', observedAt: '2026-12-01T10:30:00Z' }),
        label({ messageId: 'm3', source: 'approval', polarity: 'success' }),
        label({ messageId: 'm4', correctionKey: 'old', observedAt: '2026-11-01T10:00:00Z' }),
      ],
      outcome({ labelCount: 4 }),
    );
    s.replaceSessionLabels(
      's9',
      [label({ sessionId: 's9', personalityId: 'other', messageId: 'm1', correctionKey: 'x' })],
      outcome({ sessionId: 's9', personalityId: 'other' }),
    );
    const rows = s.corrections('sage', '2026-12-01T00:00:00.000Z');
    expect(rows.map((r) => [r.key, r.reversed, r.evidence])).toEqual([
      ['use-npm', true, 'no, use npm'],
      ['be-brief', false, 'no, use npm'],
    ]);
    expect(rows[0]?.sessionId).toBe('s1');
  });
});
