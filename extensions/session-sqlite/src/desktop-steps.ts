import Database from '@ethosagent/sqlite';

// ---------------------------------------------------------------------------
// SqliteDesktopSteps — the `desktop_steps` recording table (plan 08, D17).
//
// Shares sessions.db with the other stores through its OWN handle, the same
// pattern as `SQLiteContextLog`: a raw `CREATE TABLE IF NOT EXISTS ... STRICT`
// outside the versioned baseline, safe to re-run on every open. There is no
// FK to `sessions`: the key is the desktop session key, which is not always a
// chat session row.
//
// Durability: no `synchronous` override, so it stays at SQLite's FULL default
// like the rest of session-sqlite (.claude/rules/sqlite-durability.md): a
// handful of rows per run, beside screenshots that take seconds.
//
// The row type is local on purpose. tools-desktop's `DesktopRecorder` matches
// it structurally and wiring passes one to the other; neither imports the
// other (plan 08 §Global Constraints). `tsc` in wiring checks the match.
// ---------------------------------------------------------------------------

export interface DesktopStepRow {
  sessionId: string;
  runSeq: number;
  step: number;
  /** Epoch milliseconds. */
  ts: number;
  actor: 'agent' | 'human' | 'system';
  tool: string;
  /** Already redacted by the recorder. */
  argsJson: string;
  effect: string;
  approval: 'none' | 'asked' | 'granted' | 'denied';
  framePath: string | null;
  ocrSha: string | null;
  guarded: boolean;
  note: string | null;
}

export interface DesktopSessionSummary {
  sessionId: string;
  runs: number;
  steps: number;
  /** Epoch milliseconds. */
  firstTs: number;
  lastTs: number;
}

const DESKTOP_STEPS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS desktop_steps (
    session_id TEXT    NOT NULL,
    run_seq    INTEGER NOT NULL,
    step       INTEGER NOT NULL,
    ts         INTEGER NOT NULL,
    actor      TEXT    NOT NULL,
    tool       TEXT    NOT NULL,
    args_json  TEXT    NOT NULL,
    effect     TEXT    NOT NULL,
    approval   TEXT    NOT NULL,
    frame_path TEXT,
    ocr_sha    TEXT,
    guarded    INTEGER NOT NULL,
    note       TEXT,
    PRIMARY KEY (session_id, run_seq, step)
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_desktop_steps_ts ON desktop_steps(ts);
  CREATE INDEX IF NOT EXISTS idx_desktop_steps_framed
    ON desktop_steps(session_id, run_seq, step) WHERE frame_path IS NOT NULL;
`;

interface StepDbRow {
  session_id: string;
  run_seq: number;
  step: number;
  ts: number;
  actor: DesktopStepRow['actor'];
  tool: string;
  args_json: string;
  effect: string;
  approval: DesktopStepRow['approval'];
  frame_path: string | null;
  ocr_sha: string | null;
  guarded: number;
  note: string | null;
}

function fromDb(r: StepDbRow): DesktopStepRow {
  return {
    sessionId: r.session_id,
    runSeq: r.run_seq,
    step: r.step,
    ts: r.ts,
    actor: r.actor,
    tool: r.tool,
    argsJson: r.args_json,
    effect: r.effect,
    approval: r.approval,
    framePath: r.frame_path,
    ocrSha: r.ocr_sha,
    guarded: r.guarded === 1,
    note: r.note,
  };
}

export class SqliteDesktopSteps {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    // sessions.db is shared cross-process; wait instead of throwing SQLITE_BUSY.
    this.db.pragma('busy_timeout = 5000');
    this.db.pragma('journal_mode = WAL');
    this.db.exec(DESKTOP_STEPS_SCHEMA);
  }

  /** Throws on a duplicate (sessionId, runSeq, step): the primary key refuses it. */
  async appendStep(row: DesktopStepRow): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO desktop_steps
         (session_id, run_seq, step, ts, actor, tool, args_json, effect, approval,
          frame_path, ocr_sha, guarded, note)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.sessionId,
        row.runSeq,
        row.step,
        row.ts,
        row.actor,
        row.tool,
        row.argsJson,
        row.effect,
        row.approval,
        row.framePath,
        row.ocrSha,
        row.guarded ? 1 : 0,
        row.note,
      );
  }

  /** Ordered by (run_seq, step); rowid breaks any remaining tie. */
  async listSteps(sessionId: string, runSeq?: number): Promise<DesktopStepRow[]> {
    const rows =
      runSeq === undefined
        ? this.db
            .prepare(
              `SELECT *, rowid AS _row FROM desktop_steps WHERE session_id = ?
               ORDER BY run_seq ASC, step ASC, _row ASC`,
            )
            .all(sessionId)
        : this.db
            .prepare(
              `SELECT *, rowid AS _row FROM desktop_steps WHERE session_id = ? AND run_seq = ?
               ORDER BY run_seq ASC, step ASC, _row ASC`,
            )
            .all(sessionId, runSeq);
    return (rows as unknown as StepDbRow[]).map(fromDb);
  }

  /** Newest row of a session that has a frame (run_seq, step, rowid descending); null when none. */
  async latestFramedStep(sessionId: string): Promise<DesktopStepRow | null> {
    const row = this.db
      .prepare(
        `SELECT *, rowid AS _row FROM desktop_steps
         WHERE session_id = ? AND frame_path IS NOT NULL
         ORDER BY run_seq DESC, step DESC, _row DESC LIMIT 1`,
      )
      .get(sessionId);
    return row ? fromDb(row as unknown as StepDbRow) : null;
  }

  /** One row per recorded session, most recently active first (`ethos desktop ls`). */
  async listSessions(): Promise<DesktopSessionSummary[]> {
    const rows = this.db
      .prepare(
        `SELECT session_id, COUNT(DISTINCT run_seq) AS runs, COUNT(*) AS steps,
                MIN(ts) AS first_ts, MAX(ts) AS last_ts
         FROM desktop_steps GROUP BY session_id
         ORDER BY last_ts DESC, session_id ASC`,
      )
      .all() as unknown as Array<{
      session_id: string;
      runs: number;
      steps: number;
      first_ts: number;
      last_ts: number;
    }>;
    return rows.map((r) => ({
      sessionId: r.session_id,
      runs: r.runs,
      steps: r.steps,
      firstTs: r.first_ts,
      lastTs: r.last_ts,
    }));
  }

  /** Highest recorded run sequence of a session; 0 when nothing is recorded. */
  async maxRunSeq(sessionId: string): Promise<number> {
    const row = this.db
      .prepare('SELECT MAX(run_seq) AS m FROM desktop_steps WHERE session_id = ?')
      .get(sessionId) as unknown as { m: number | null };
    return row.m ?? 0;
  }

  /** Distinct run sequence numbers recorded for a session, ascending. */
  async listRuns(sessionId: string): Promise<number[]> {
    const rows = this.db
      .prepare('SELECT DISTINCT run_seq FROM desktop_steps WHERE session_id = ? ORDER BY run_seq')
      .all(sessionId) as unknown as Array<{ run_seq: number }>;
    return rows.map((r) => r.run_seq);
  }

  /**
   * Deletes every row with `ts < cutoffMs` (an epoch-ms cutoff, not an age) and
   * returns the frame paths of the removed rows so the caller can delete the PNGs.
   */
  async prune(cutoffMs: number): Promise<string[]> {
    // One IMMEDIATE transaction so a row appended between the SELECT and the DELETE
    // cannot be deleted without its frame path being returned.
    const tx = this.db.transaction((): string[] => {
      const paths = this.db
        .prepare('SELECT frame_path FROM desktop_steps WHERE ts < ? AND frame_path IS NOT NULL')
        .all(cutoffMs) as unknown as Array<{ frame_path: string }>;
      this.db.prepare('DELETE FROM desktop_steps WHERE ts < ?').run(cutoffMs);
      return paths.map((p) => p.frame_path);
    });
    return tx.immediate();
  }

  close(): void {
    this.db.close();
  }
}
