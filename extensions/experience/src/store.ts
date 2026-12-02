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
  return join(dataDir, EXPERIENCE_DB_RELATIVE);
}

/** Canonical ISO form, so string comparison and `ORDER BY` on timestamps agree with time order. */
function iso(x: string | number): string {
  return new Date(x).toISOString();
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

const LABEL_COLS = `id, session_id AS sessionId, session_key AS sessionKey,
  personality_id AS personalityId, message_id AS messageId, source, polarity, confidence, evidence,
  correction_key AS correctionKey, reversed, observed_at AS observedAt, labelled_at AS labelledAt`;

const OUTCOME_COLS = `session_id AS sessionId, personality_id AS personalityId, outcome, confidence,
  label_count AS labelCount, window_end AS windowEnd, case_ids AS caseIds,
  reflected_at AS reflectedAt, candidate_id AS candidateId, updated_at AS updatedAt`;

const STATS_COLS = `personality_id AS personalityId, lesson_id AS lessonId, helpful, harmful, exposures,
  last_used_at AS lastUsedAt, retired_at AS retiredAt, retired_reason AS retiredReason`;

type LabelRow = Omit<OutcomeLabel, 'correctionKey' | 'reversed'> & {
  correctionKey: string | null;
  reversed: number;
};
type OutcomeRow = Omit<SessionOutcomeRow, 'caseIds'> & { caseIds: string };
type FeedbackRow = Omit<FeedbackInput, 'note'> & { note: string | null; createdAt: string };

function parseStringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
}

function toLabel({ correctionKey, reversed, ...rest }: LabelRow): OutcomeLabel {
  return {
    ...rest,
    ...(correctionKey === null ? {} : { correctionKey }),
    reversed: reversed === 1,
  };
}

export class SQLiteExperienceStore {
  private readonly db: Db;
  private closed = false;

  private readonly insertFeedback;
  private readonly feedbackRows;
  private readonly deleteLabels;
  private readonly insertLabel;
  private readonly upsertOutcome;
  private readonly labelRows;
  private readonly setCases;
  private readonly setReflected;
  private readonly insertExposure;
  private readonly exposureRows;
  private readonly markCounted;
  private readonly bumpStats;
  private readonly statsRows;
  private readonly retiredRows;
  private readonly upsertRetired;
  private readonly correctionRows;
  private readonly replaceTx;
  private readonly countsTx;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');
    migrate(this.db, { name: 'experience', targetVersion: SCHEMA_VERSION, baseline: SCHEMA });

    const db = this.db;
    this.insertFeedback = db.prepare(
      `INSERT INTO feedback_events
         (id, session_id, message_id, personality_id, rating, note, surface, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.feedbackRows = db.prepare(
      `SELECT session_id AS sessionId, message_id AS messageId, personality_id AS personalityId,
              rating, note, surface, created_at AS createdAt
       FROM (SELECT *, rowid AS _row,
                    ROW_NUMBER() OVER (PARTITION BY message_id ORDER BY created_at DESC, rowid DESC) AS rn
             FROM feedback_events WHERE session_id = ?)
       WHERE rn = 1 AND rating <> 'cleared' ORDER BY created_at, _row`,
    );
    this.deleteLabels = db.prepare('DELETE FROM outcome_labels WHERE session_id = ?');
    this.insertLabel = db.prepare(
      `INSERT INTO outcome_labels
         (id, session_id, session_key, personality_id, message_id, source, polarity, confidence,
          evidence, correction_key, reversed, observed_at, labelled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.upsertOutcome = db.prepare(
      `INSERT INTO session_outcomes
         (session_id, personality_id, outcome, confidence, label_count, window_end, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         personality_id = excluded.personality_id, outcome = excluded.outcome,
         confidence = excluded.confidence, label_count = excluded.label_count,
         window_end = excluded.window_end, updated_at = excluded.updated_at`,
    );
    this.labelRows = db.prepare(
      `SELECT ${LABEL_COLS} FROM outcome_labels WHERE session_id = ? ORDER BY observed_at, rowid`,
    );
    this.setCases = db.prepare('UPDATE session_outcomes SET case_ids = ? WHERE session_id = ?');
    this.setReflected = db.prepare(
      'UPDATE session_outcomes SET reflected_at = ?, candidate_id = ? WHERE session_id = ?',
    );
    this.insertExposure = db.prepare(
      `INSERT INTO lesson_exposures (id, session_id, personality_id, lesson_ids, exposed_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.exposureRows = db.prepare(
      `SELECT id, session_id AS sessionId, personality_id AS personalityId, lesson_ids AS lessonIds,
              exposed_at AS exposedAt
       FROM lesson_exposures
       WHERE personality_id = ? AND counted_at IS NULL AND exposed_at < ?
       ORDER BY exposed_at, rowid LIMIT ?`,
    );
    this.markCounted = db.prepare(
      `UPDATE lesson_exposures SET counted_at = ?, counted_as = ?
       WHERE id = ? AND personality_id = ? AND counted_at IS NULL`,
    );
    this.bumpStats = db.prepare(
      `INSERT INTO lesson_stats (personality_id, lesson_id, helpful, harmful, exposures, last_used_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(personality_id, lesson_id) DO UPDATE SET
         helpful = helpful + excluded.helpful, harmful = harmful + excluded.harmful,
         exposures = exposures + 1,
         last_used_at = CASE WHEN last_used_at IS NULL OR last_used_at < excluded.last_used_at
                             THEN excluded.last_used_at ELSE last_used_at END`,
    );
    this.statsRows = db.prepare(
      `SELECT ${STATS_COLS} FROM lesson_stats WHERE personality_id = ? ORDER BY lesson_id`,
    );
    this.retiredRows = db.prepare(
      'SELECT lesson_id AS lessonId FROM lesson_stats WHERE personality_id = ? AND retired_at IS NOT NULL',
    );
    this.upsertRetired = db.prepare(
      `INSERT INTO lesson_stats (personality_id, lesson_id, retired_at, retired_reason)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(personality_id, lesson_id) DO UPDATE SET
         retired_at = excluded.retired_at, retired_reason = excluded.retired_reason`,
    );
    this.correctionRows = db.prepare(
      `SELECT correction_key AS key, session_id AS sessionId, observed_at AS observedAt, reversed,
              evidence
       FROM outcome_labels
       WHERE personality_id = ? AND source = 'correction' AND correction_key IS NOT NULL
         AND observed_at >= ?
       ORDER BY observed_at, rowid`,
    );

    this.replaceTx = db.transaction(
      (
        sessionId: string,
        labels: OutcomeLabel[],
        outcome: Omit<SessionOutcomeRow, 'caseIds' | 'reflectedAt' | 'candidateId'>,
      ) => {
        this.deleteLabels.run(sessionId);
        for (const l of labels) {
          this.insertLabel.run(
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
            iso(l.observedAt),
            iso(l.labelledAt),
          );
        }
        this.upsertOutcome.run(
          sessionId,
          outcome.personalityId,
          outcome.outcome,
          outcome.confidence,
          outcome.labelCount,
          iso(outcome.windowEnd),
          iso(outcome.updatedAt),
        );
      },
    );
    this.countsTx = db.transaction((updates: readonly CounterUpdate[]) => {
      let applied = 0;
      for (const u of updates) {
        const at = iso(u.at);
        if (this.markCounted.run(at, u.as, u.exposureId, u.personalityId).changes !== 1) continue;
        applied++;
        for (const lessonId of u.lessonIds) {
          this.bumpStats.run(
            u.personalityId,
            lessonId,
            u.as === 'success' ? 1 : 0,
            u.as === 'failure' ? 1 : 0,
            at,
          );
        }
      }
      return { applied };
    });
  }

  /** Read-only diagnostics and the store's own tests; never write through this. */
  get database(): Db {
    return this.db;
  }

  /** Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // --- feedback --------------------------------------------------------------

  recordFeedback(input: FeedbackInput, now: () => number = Date.now): { id: string } {
    const id = randomUUID();
    this.insertFeedback.run(
      id,
      input.sessionId,
      input.messageId,
      input.personalityId,
      input.rating,
      input.note ?? null,
      input.surface,
      iso(now()),
    );
    return { id };
  }

  /** Latest event per message (ORDER BY created_at, rowid); 'cleared' rows drop the message. */
  latestFeedback(sessionId: string): Array<FeedbackInput & { createdAt: string }> {
    return (this.feedbackRows.all(sessionId) as FeedbackRow[]).map(({ note, ...rest }) => ({
      ...rest,
      ...(note === null ? {} : { note }),
    }));
  }

  // --- labels and session outcomes ------------------------------------------

  /**
   * ONE transaction: delete then insert this session's labels, upsert its session_outcomes row. The
   * upsert keeps `reflected_at`, `candidate_id` and `case_ids`. A label for another session or a
   * duplicate label id throws and rolls everything back.
   */
  replaceSessionLabels(
    sessionId: string,
    labels: OutcomeLabel[],
    outcome: Omit<SessionOutcomeRow, 'caseIds' | 'reflectedAt' | 'candidateId'>,
  ): void {
    const stray = labels.find((l) => l.sessionId !== sessionId);
    if (stray) {
      throw new Error(
        `replaceSessionLabels(${sessionId}): label ${stray.id} belongs to session ${stray.sessionId}`,
      );
    }
    this.replaceTx(sessionId, labels, outcome);
  }

  labelsFor(sessionId: string): OutcomeLabel[] {
    return (this.labelRows.all(sessionId) as LabelRow[]).map(toLabel);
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
    let sql = `SELECT ${OUTCOME_COLS} FROM session_outcomes WHERE ${where.join(' AND ')} ORDER BY updated_at, rowid`;
    if (filter.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(filter.limit);
    }
    return (this.db.prepare(sql).all(...params) as OutcomeRow[]).map((r) => ({
      ...r,
      caseIds: parseStringArray(r.caseIds),
    }));
  }

  markMined(sessionId: string, caseIds: readonly string[]): void {
    this.setCases.run(JSON.stringify(caseIds), sessionId);
  }

  markReflected(sessionId: string, candidateId: string | null, at: string): void {
    this.setReflected.run(iso(at), candidateId, sessionId);
  }

  // --- lesson exposures and counters ----------------------------------------

  recordExposure(input: Omit<LessonExposure, 'id'>): void {
    this.insertExposure.run(
      randomUUID(),
      input.sessionId,
      input.personalityId,
      JSON.stringify(input.lessonIds),
      iso(input.exposedAt),
    );
  }

  uncountedExposures(
    personalityId: string,
    settledBefore: string,
    limit: number,
  ): LessonExposure[] {
    return (
      this.exposureRows.all(personalityId, iso(settledBefore), limit) as Array<
        Omit<LessonExposure, 'lessonIds'> & { lessonIds: string }
      >
    ).map((r) => ({ ...r, lessonIds: parseStringArray(r.lessonIds) }));
  }

  /**
   * ONE transaction: set counted_at/counted_as WHERE counted_at IS NULL (and the exposure belongs to
   * the update's personality), then bump lesson_stats only for rows that changed. `exposures` and
   * `last_used_at` move for every applied row, `skipped` included (preflight M14); helpful/harmful
   * move on success/failure only.
   */
  applyCounts(updates: readonly CounterUpdate[]): { applied: number } {
    return this.countsTx(updates);
  }

  stats(personalityId: string): LessonStats[] {
    return this.statsRows.all(personalityId) as LessonStats[];
  }

  retiredIds(personalityId: string): ReadonlySet<string> {
    const rows = this.retiredRows.all(personalityId) as Array<{ lessonId: string }>;
    return new Set(rows.map((r) => r.lessonId));
  }

  /**
   * Retire or restore a lesson. `actor` is audited by the caller (E2 records it through
   * `recordSafetyApproval`); the table has no column for it, so it is not stored here.
   */
  setRetired(input: {
    personalityId: string;
    lessonId: string;
    retired: boolean;
    reason: string;
    actor: string;
    at: string;
  }): void {
    this.upsertRetired.run(
      input.personalityId,
      input.lessonId,
      input.retired ? iso(input.at) : null,
      input.retired ? input.reason : null,
    );
  }

  // --- corrections -----------------------------------------------------------

  corrections(personalityId: string, since: string): CorrectionRecord[] {
    return (
      this.correctionRows.all(personalityId, iso(since)) as Array<
        Omit<CorrectionRecord, 'reversed'> & { reversed: number }
      >
    ).map((r) => ({ ...r, reversed: r.reversed === 1 }));
  }
}
