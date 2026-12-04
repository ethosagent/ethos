import type {
  GoalAttempt,
  GoalEvent,
  GoalEventType,
  LockPayload,
  VerificationLevel,
} from '@ethosagent/types';
import { ReviewGoalStore } from './review-store';

// The bounded, read-only queries behind the verification metrics (extensions/goal-verifier/src/metrics.ts).
// The window is applied in SQL, so a page load reads the goals that were alive in the window and only the six
// verifier event types of those, never every goal ever created. Not re-exported from index.ts (it extends the
// class defined there); import `@ethosagent/goal-store/metrics`. Pinned by __tests__/metrics-store.test.ts.

/** The event types the metrics read; everything else (turn text, tool calls) is never loaded. */
export const METRIC_EVENT_TYPES: readonly GoalEventType[] = [
  'checks_drafted',
  'checks_locked',
  'review_requested',
  'review_started',
  'review_decided',
  'lock_violation',
];

/** Ids per `IN (...)` list. */
const CHUNK = 500;

export interface MetricsGoal {
  id: string;
  status: string;
  startedAt: number;
  completedAt: number | null;
  verificationLevel: VerificationLevel | null;
  /** A `reopen` review row exists (one per goal, ruling P15). */
  reopened: boolean;
}

export interface MetricsAttempt {
  goalId: string;
  completedAt: number;
  verdict: NonNullable<GoalAttempt['verdict']>;
}

export interface MetricsLock {
  goalId: string;
  approvedAt: number;
  payload: LockPayload;
}

export interface MetricsWindowData {
  goals: MetricsGoal[];
  /** Verifier events of those goals, ordered by goal then seq. */
  events: GoalEvent[];
  /** Attempts with a verdict that finished in `[since, until]`. */
  attempts: MetricsAttempt[];
  locks: MetricsLock[];
}

interface GoalDbRow {
  id: string;
  status: string;
  started_at: number;
  completed_at: number | null;
  verification_level: string | null;
  reopened: number;
}

// A goal is alive in the window when it started by `until` and its last sign of life is at or after `since`.
// Failed goals carry no `completed_at`, so the end is the latest of: completion, last event, lock approval,
// last attempt. Each lookup is one index probe (goal_events_goal, the lock PK, goal_attempts_goal).
const ALIVE = `
  g.started_at <= ? AND MAX(
    g.started_at,
    COALESCE(g.completed_at, 0),
    COALESCE((SELECT e.created_at FROM goal_events e WHERE e.goal_id = g.id ORDER BY e.seq DESC LIMIT 1), 0),
    COALESCE((SELECT l.approved_at FROM goal_check_locks l WHERE l.goal_id = g.id), 0),
    COALESCE((SELECT MAX(a.completed_at) FROM goal_attempts a WHERE a.goal_id = g.id), 0)
  ) >= ?`;

const marks = (n: number): string => Array.from({ length: n }, () => '?').join(', ');

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

export class MetricsGoalStore extends ReviewGoalStore {
  constructor(dbPath: string) {
    super(dbPath);
    // Additive and idempotent, like the other indexes of the schema: lets the events read hit only the six
    // verifier types instead of every tool and turn event of a goal.
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS goal_events_type ON goal_events(event_type, goal_id, seq)',
    );
  }

  /** Everything the metrics need for `[since, until]` (epoch ms), in 1 + 3 per 500 goals read-only queries. */
  metricsWindow(since: number, until: number): MetricsWindowData {
    const rows = this.db
      .prepare(
        `SELECT g.id, g.status, g.started_at, g.completed_at, g.verification_level,
           EXISTS (SELECT 1 FROM goal_reviews r WHERE r.goal_id = g.id AND r.kind = 'reopen') AS reopened
         FROM goals g WHERE ${ALIVE} ORDER BY g.started_at, g.rowid`,
      )
      .all(until, since) as GoalDbRow[];
    const goals: MetricsGoal[] = rows.map((r) => ({
      id: r.id,
      status: r.status,
      startedAt: r.started_at,
      completedAt: r.completed_at,
      verificationLevel: r.verification_level as VerificationLevel | null,
      reopened: r.reopened === 1,
    }));
    const events: GoalEvent[] = [];
    const attempts: MetricsAttempt[] = [];
    const locks: MetricsLock[] = [];
    for (const ids of chunks(goals.map((g) => g.id))) {
      const eventRows = this.db
        .prepare(
          `SELECT id, goal_id, seq, event_type, payload, created_at FROM goal_events
           WHERE event_type IN (${marks(METRIC_EVENT_TYPES.length)}) AND goal_id IN (${marks(ids.length)})
           ORDER BY goal_id, seq`,
        )
        .all(...METRIC_EVENT_TYPES, ...ids) as Array<{
        id: number;
        goal_id: string;
        seq: number;
        event_type: string;
        payload: string;
        created_at: number;
      }>;
      for (const r of eventRows) {
        events.push({
          id: r.id,
          goalId: r.goal_id,
          seq: r.seq,
          eventType: r.event_type as GoalEventType,
          payload: JSON.parse(r.payload),
          createdAt: r.created_at,
        });
      }
      const attemptRows = this.db
        .prepare(
          `SELECT goal_id, verdict, completed_at FROM goal_attempts
           WHERE goal_id IN (${marks(ids.length)}) AND verdict IS NOT NULL
             AND completed_at >= ? AND completed_at <= ?
           ORDER BY goal_id, n`,
        )
        .all(...ids, since, until) as Array<{
        goal_id: string;
        verdict: string;
        completed_at: number;
      }>;
      for (const r of attemptRows) {
        attempts.push({
          goalId: r.goal_id,
          completedAt: r.completed_at,
          verdict: JSON.parse(r.verdict),
        });
      }
      const lockRows = this.db
        .prepare(
          `SELECT goal_id, payload_json, approved_at FROM goal_check_locks
           WHERE goal_id IN (${marks(ids.length)}) ORDER BY goal_id`,
        )
        .all(...ids) as Array<{ goal_id: string; payload_json: string; approved_at: number }>;
      for (const r of lockRows) {
        locks.push({
          goalId: r.goal_id,
          approvedAt: r.approved_at,
          payload: JSON.parse(r.payload_json),
        });
      }
    }
    return { goals, events, attempts, locks };
  }

  /** The subset of `ids` that name a goal in this store. */
  knownGoalIds(ids: Iterable<string>): Set<string> {
    const known = new Set<string>();
    for (const part of chunks([...new Set(ids)])) {
      const rows = this.db
        .prepare(`SELECT id FROM goals WHERE id IN (${marks(part.length)})`)
        .all(...part) as Array<{ id: string }>;
      for (const r of rows) known.add(r.id);
    }
    return known;
  }
}
