// `learning/experience.db`: the experience flywheel's store (plan experience-flywheel A1).
//
// Single writer: `SQLiteExperienceStore` is the only code that writes these tables
//   - outcome_labels / session_outcomes: `replaceSessionLabels` (+ `markMined` / `markReflected` for the
//     bookkeeping columns)
//   - lesson_exposures inserts: `recordExposure`, called by the PlaybookInjector only
//   - counters (lesson_stats helpful/harmful/exposures): `applyCounts`
//   - retire flag: `setRetired`
//
// Durability: `synchronous = NORMAL`. Labels are recomputed from sessions.db every night and a lost
// exposure under-counts by one, so a power cut costs nothing that matters. Pinned by
// `__tests__/store.test.ts` ("durability posture"); listed in .claude/rules/sqlite-durability.md.
// The caller passes a path whose parent directory exists (wiring creates it through Storage).
// Every table is STRICT and every ordered read tie-breaks on `rowid`.

import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database, { type Database as Db, migrate } from '@ethosagent/sqlite';
import type {
  CorrectionRecord,
  CounterUpdate,
  FeedbackInput,
  LessonExposure,
  LessonStats,
  OutcomeLabel,
  OutcomeSignal,
  SessionOutcome,
  SessionOutcomeRow,
} from './types';

export const EXPERIENCE_DB_RELATIVE = 'learning/experience.db';

export function experienceDbPath(dataDir: string): string {
  return join(dataDir, 'learning', 'experience.db');
}

/** Deterministic label id: `sha256(source|sessionId|messageId|observedAt)` truncated to 16 hex chars. */
export function labelId(
  s: Pick<OutcomeSignal, 'source' | 'sessionId' | 'messageId' | 'observedAt'>,
): string {
  return createHash('sha256')
    .update(`${s.source}|${s.sessionId}|${s.messageId ?? ''}|${s.observedAt}`)
    .digest('hex')
    .slice(0, 16);
}

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS feedback_events (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
  personality_id TEXT NOT NULL,
  rating TEXT NOT NULL CHECK (rating IN ('up','down','cleared')),
  note TEXT, surface TEXT NOT NULL CHECK (surface IN ('web','cli','tui')),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_feedback_session ON feedback_events(session_id, created_at);

CREATE TABLE IF NOT EXISTS outcome_labels (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, session_key TEXT NOT NULL,
  personality_id TEXT NOT NULL, message_id TEXT,
  source TEXT NOT NULL CHECK (source IN ('goal_verdict','user_feedback','correction','approval',
    'reversal','tool_error','retry','undo','rewind','eval','verifier')),
  polarity TEXT NOT NULL CHECK (polarity IN ('success','failure')),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  evidence TEXT NOT NULL, correction_key TEXT, reversed INTEGER NOT NULL DEFAULT 0,
  observed_at TEXT NOT NULL, labelled_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_labels_session ON outcome_labels(session_id);
CREATE INDEX IF NOT EXISTS idx_labels_correction ON outcome_labels(personality_id, source, observed_at);

CREATE TABLE IF NOT EXISTS session_outcomes (
  session_id TEXT PRIMARY KEY, personality_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success','failure','mixed','unclear','recovered')),
  confidence REAL NOT NULL, label_count INTEGER NOT NULL, window_end TEXT NOT NULL,
  case_ids TEXT NOT NULL DEFAULT '[]', reflected_at TEXT, candidate_id TEXT, updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_outcomes_unreflected ON session_outcomes(personality_id, reflected_at, updated_at);

CREATE TABLE IF NOT EXISTS lesson_exposures (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, personality_id TEXT NOT NULL,
  lesson_ids TEXT NOT NULL, exposed_at TEXT NOT NULL,
  counted_at TEXT, counted_as TEXT CHECK (counted_as IN ('success','failure','skipped'))
) STRICT;
CREATE INDEX IF NOT EXISTS idx_exposures_uncounted ON lesson_exposures(personality_id, counted_at, exposed_at);

CREATE TABLE IF NOT EXISTS lesson_stats (
  personality_id TEXT NOT NULL, lesson_id TEXT NOT NULL,
  helpful INTEGER NOT NULL DEFAULT 0, harmful INTEGER NOT NULL DEFAULT 0, exposures INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT, retired_at TEXT, retired_reason TEXT,
  PRIMARY KEY (personality_id, lesson_id)
) STRICT;
`;

interface LabelRow {
  id: string;
  session_id: string;
  session_key: string;
  personality_id: string;
  message_id: string | null;
  source: OutcomeLabel['source'];
  polarity: OutcomeLabel['polarity'];
  confidence: number;
  evidence: string;
  correction_key: string | null;
  reversed: number;
  observed_at: string;
  labelled_at: string;
}

interface OutcomeRow {
  session_id: string;
  personality_id: string;
  outcome: SessionOutcome;
  confidence: number;
  label_count: number;
  window_end: string;
  case_ids: string;
  reflected_at: string | null;
  candidate_id: string | null;
  updated_at: string;
}

interface StatsRow {
  personality_id: string;
  lesson_id: string;
  helpful: number;
  harmful: number;
  exposures: number;
  last_used_at: string | null;
  retired_at: string | null;
  retired_reason: string | null;
}

interface ExposureRow {
  id: string;
  session_id: string;
  personality_id: string;
  lesson_ids: string;
  exposed_at: string;
}

interface FeedbackRow {
  session_id: string;
  message_id: string;
  personality_id: string;
  rating: FeedbackInput['rating'];
  note: string | null;
  surface: FeedbackInput['surface'];
  created_at: string;
}

function parseStringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
}

function toLabel(r: LabelRow): OutcomeLabel {
  return {
    id: r.id,
    source: r.source,
    sessionId: r.session_id,
    sessionKey: r.session_key,
    personalityId: r.personality_id,
    messageId: r.message_id,
    polarity: r.polarity,
    confidence: r.confidence,
    evidence: r.evidence,
    ...(r.correction_key === null ? {} : { correctionKey: r.correction_key }),
    reversed: r.reversed === 1,
    observedAt: r.observed_at,
    labelledAt: r.labelled_at,
  };
}

function toOutcome(r: OutcomeRow): SessionOutcomeRow {
  return {
    sessionId: r.session_id,
    personalityId: r.personality_id,
    outcome: r.outcome,
    confidence: r.confidence,
    labelCount: r.label_count,
    windowEnd: r.window_end,
    caseIds: parseStringArray(r.case_ids),
    reflectedAt: r.reflected_at,
    candidateId: r.candidate_id,
    updatedAt: r.updated_at,
  };
}

function toStats(r: StatsRow): LessonStats {
  return {
    personalityId: r.personality_id,
    lessonId: r.lesson_id,
    helpful: r.helpful,
    harmful: r.harmful,
    exposures: r.exposures,
    lastUsedAt: r.last_used_at,
    retiredAt: r.retired_at,
    retiredReason: r.retired_reason,
  };
}

export class SQLiteExperienceStore {
  private readonly db: Db;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');
    migrate(this.db, {
      name: 'experience',
      targetVersion: SCHEMA_VERSION,
      baseline: SCHEMA,
    });
  }

  /** The open connection, for diagnostics and the store's own tests. */
  get database(): Db {
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  // --- feedback --------------------------------------------------------------

  recordFeedback(input: FeedbackInput, now: () => number = Date.now): { id: string } {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO feedback_events
           (id, session_id, message_id, personality_id, rating, note, surface, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.messageId,
        input.personalityId,
        input.rating,
        input.note ?? null,
        input.surface,
        new Date(now()).toISOString(),
      );
    return { id };
  }

  /** Latest event per message (ORDER BY created_at, rowid); 'cleared' rows drop the message. */
  latestFeedback(sessionId: string): Array<FeedbackInput & { createdAt: string }> {
    const rows = this.db
      .prepare(
        `SELECT session_id, message_id, personality_id, rating, note, surface, created_at
         FROM feedback_events WHERE session_id = ? ORDER BY created_at, rowid`,
      )
      .all(sessionId) as FeedbackRow[];
    const latest = new Map<string, FeedbackRow>();
    for (const r of rows) {
      latest.delete(r.message_id);
      latest.set(r.message_id, r);
    }
    return [...latest.values()]
      .filter((r) => r.rating !== 'cleared')
      .map((r) => ({
        sessionId: r.session_id,
        messageId: r.message_id,
        personalityId: r.personality_id,
        rating: r.rating,
        ...(r.note === null ? {} : { note: r.note }),
        surface: r.surface,
        createdAt: r.created_at,
      }));
  }

  // --- labels and session outcomes ------------------------------------------

  /**
   * ONE transaction: delete then insert this session's labels, upsert its session_outcomes row. The
   * upsert keeps `reflected_at`, `candidate_id` and `case_ids`.
   */
  replaceSessionLabels(
    sessionId: string,
    labels: OutcomeLabel[],
    outcome: Omit<SessionOutcomeRow, 'caseIds' | 'reflectedAt' | 'candidateId'>,
  ): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM outcome_labels WHERE session_id = ?').run(sessionId);
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO outcome_labels
           (id, session_id, session_key, personality_id, message_id, source, polarity, confidence,
            evidence, correction_key, reversed, observed_at, labelled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const l of labels) {
        insert.run(
          l.id,
          sessionId,
          l.sessionKey,
          l.personalityId,
          l.messageId,
          l.source,
          l.polarity,
          l.confidence,
          l.evidence,
          l.correctionKey ?? null,
          l.reversed ? 1 : 0,
          l.observedAt,
          l.labelledAt,
        );
      }
      this.db
        .prepare(
          `INSERT INTO session_outcomes
             (session_id, personality_id, outcome, confidence, label_count, window_end, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             personality_id = excluded.personality_id, outcome = excluded.outcome,
             confidence = excluded.confidence, label_count = excluded.label_count,
             window_end = excluded.window_end, updated_at = excluded.updated_at`,
        )
        .run(
          sessionId,
          outcome.personalityId,
          outcome.outcome,
          outcome.confidence,
          outcome.labelCount,
          outcome.windowEnd,
          outcome.updatedAt,
        );
    })();
  }

  labelsFor(sessionId: string): OutcomeLabel[] {
    const rows = this.db
      .prepare('SELECT * FROM outcome_labels WHERE session_id = ? ORDER BY observed_at, rowid')
      .all(sessionId) as LabelRow[];
    return rows.map(toLabel);
  }

  sessionOutcomes(filter: {
    personalityId: string;
    outcomes?: readonly SessionOutcome[];
    unreflected?: boolean;
    limit?: number;
  }): SessionOutcomeRow[] {
    const where = ['personality_id = ?'];
    const params: Array<string | number> = [filter.personalityId];
    if (filter.outcomes) {
      where.push(`outcome IN (${filter.outcomes.map(() => '?').join(',') || 'NULL'})`);
      params.push(...filter.outcomes);
    }
    if (filter.unreflected) where.push('reflected_at IS NULL');
    let sql = `SELECT * FROM session_outcomes WHERE ${where.join(' AND ')} ORDER BY updated_at, rowid`;
    if (filter.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(filter.limit);
    }
    return (this.db.prepare(sql).all(...params) as OutcomeRow[]).map(toOutcome);
  }

  markMined(sessionId: string, caseIds: readonly string[]): void {
    this.db
      .prepare('UPDATE session_outcomes SET case_ids = ? WHERE session_id = ?')
      .run(JSON.stringify(caseIds), sessionId);
  }

  markReflected(sessionId: string, candidateId: string | null, at: string): void {
    this.db
      .prepare(
        'UPDATE session_outcomes SET reflected_at = ?, candidate_id = ? WHERE session_id = ?',
      )
      .run(at, candidateId, sessionId);
  }

  // --- lesson exposures and counters ----------------------------------------

  recordExposure(input: Omit<LessonExposure, 'id'>): void {
    this.db
      .prepare(
        `INSERT INTO lesson_exposures (id, session_id, personality_id, lesson_ids, exposed_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        input.sessionId,
        input.personalityId,
        JSON.stringify(input.lessonIds),
        input.exposedAt,
      );
  }

  uncountedExposures(
    personalityId: string,
    settledBefore: string,
    limit: number,
  ): LessonExposure[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, personality_id, lesson_ids, exposed_at FROM lesson_exposures
         WHERE personality_id = ? AND counted_at IS NULL AND exposed_at < ?
         ORDER BY exposed_at, rowid LIMIT ?`,
      )
      .all(personalityId, settledBefore, limit) as ExposureRow[];
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      personalityId: r.personality_id,
      lessonIds: parseStringArray(r.lesson_ids),
      exposedAt: r.exposed_at,
    }));
  }

  /**
   * ONE transaction: set counted_at/counted_as WHERE counted_at IS NULL, then bump lesson_stats only
   * for rows that changed. `exposures` and `last_used_at` move for every applied row, `skipped`
   * included (preflight M14); helpful/harmful move on success/failure only.
   */
  applyCounts(updates: readonly CounterUpdate[]): { applied: number } {
    return this.db.transaction(() => {
      let applied = 0;
      const mark = this.db.prepare(
        'UPDATE lesson_exposures SET counted_at = ?, counted_as = ? WHERE id = ? AND counted_at IS NULL',
      );
      const bump = this.db.prepare(
        `INSERT INTO lesson_stats (personality_id, lesson_id, helpful, harmful, exposures, last_used_at)
         VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(personality_id, lesson_id) DO UPDATE SET
           helpful = helpful + excluded.helpful, harmful = harmful + excluded.harmful,
           exposures = exposures + 1,
           last_used_at = CASE WHEN last_used_at IS NULL OR last_used_at < excluded.last_used_at
                               THEN excluded.last_used_at ELSE last_used_at END`,
      );
      for (const u of updates) {
        if (mark.run(u.at, u.as, u.exposureId).changes !== 1) continue;
        applied++;
        for (const lessonId of u.lessonIds) {
          bump.run(
            u.personalityId,
            lessonId,
            u.as === 'success' ? 1 : 0,
            u.as === 'failure' ? 1 : 0,
            u.at,
          );
        }
      }
      return { applied };
    })();
  }

  stats(personalityId: string): LessonStats[] {
    const rows = this.db
      .prepare('SELECT * FROM lesson_stats WHERE personality_id = ? ORDER BY lesson_id')
      .all(personalityId) as StatsRow[];
    return rows.map(toStats);
  }

  retiredIds(personalityId: string): ReadonlySet<string> {
    const rows = this.db
      .prepare(
        'SELECT lesson_id FROM lesson_stats WHERE personality_id = ? AND retired_at IS NOT NULL',
      )
      .all(personalityId) as Array<{ lesson_id: string }>;
    return new Set(rows.map((r) => r.lesson_id));
  }

  /**
   * Retire or restore a lesson. `actor` is accepted for the caller's audit trail; the table has no
   * column for it, so it is not stored here.
   */
  setRetired(input: {
    personalityId: string;
    lessonId: string;
    retired: boolean;
    reason: string;
    actor: string;
    at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO lesson_stats (personality_id, lesson_id, retired_at, retired_reason)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(personality_id, lesson_id) DO UPDATE SET
           retired_at = excluded.retired_at, retired_reason = excluded.retired_reason`,
      )
      .run(
        input.personalityId,
        input.lessonId,
        input.retired ? input.at : null,
        input.retired ? input.reason : null,
      );
  }

  // --- corrections -----------------------------------------------------------

  corrections(personalityId: string, since: string): CorrectionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT correction_key, session_id, observed_at, reversed, evidence FROM outcome_labels
         WHERE personality_id = ? AND source = 'correction' AND correction_key IS NOT NULL
           AND observed_at >= ?
         ORDER BY observed_at, rowid`,
      )
      .all(personalityId, since) as Array<{
      correction_key: string;
      session_id: string;
      observed_at: string;
      reversed: number;
      evidence: string;
    }>;
    return rows.map((r) => ({
      key: r.correction_key,
      sessionId: r.session_id,
      observedAt: r.observed_at,
      reversed: r.reversed === 1,
      evidence: r.evidence,
    }));
  }
}
