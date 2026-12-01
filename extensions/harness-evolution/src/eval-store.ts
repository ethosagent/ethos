// Evaluations, task scores and the held-out quota of the evolution archive (split out of store.ts).
//
// Not a second writer: `SQLiteEvolutionArchive` constructs this over its own connection and
// delegates every method, so the archive stays the single writer class outside this package
// (`__tests__/structure.test.ts` pins that only store.ts and run-suite.ts import the sqlite module).

import type { Database as Db } from '@ethosagent/sqlite';
import type { MetricsInput } from './metrics';
import { type EvalDbRow, parseStringArray, toEvaluation } from './store-rows';
import type { EvalSplit, EvaluationRow, HeldoutQueryRow, TaskScoreRow, VariantRow } from './types';

/** `heldout_queries.evaluation_id` of a query whose evaluation has not been recorded yet. */
export const PENDING_EVALUATION = '';

export class EvaluationStore {
  constructor(private readonly db: Db) {}

  // --- evaluations ----------------------------------------------------------

  /**
   * One transaction for the evaluation and its task scores. A held-out evaluation with any
   * non-null `feedback` is refused (R2): held-out text must never be storable where the mutator
   * input builder could read it. Pinned by `__tests__/store.test.ts` "R2 heldout feedback refused".
   */
  recordEvaluation(e: EvaluationRow, scores: readonly TaskScoreRow[]): void {
    if (e.split === 'heldout' && scores.some((s) => s.feedback !== null)) {
      throw new Error('R2: heldout task scores must not carry feedback');
    }
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO evaluations (id, variant_id, context_hash, split, stage, suite_version, n, mean_score,
             passes, verified_share, cost_usd, stopped_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          e.id,
          e.variantId,
          e.contextHash,
          e.split,
          e.stage,
          e.suiteVersion,
          e.n,
          e.meanScore,
          e.passes,
          e.verifiedShare,
          e.costUsd,
          e.stoppedBy,
          e.createdAt,
        );
      const ins = this.db.prepare(
        `INSERT INTO task_scores (evaluation_id, task_id, score, passed, verified, method, cost_usd, flags, feedback)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const s of scores) {
        ins.run(
          e.id,
          s.taskId,
          s.score,
          s.passed ? 1 : 0,
          s.verified ? 1 : 0,
          s.method,
          s.costUsd,
          JSON.stringify(s.flags),
          s.feedback,
        );
      }
    })();
  }

  latestEvaluation(
    variantId: string,
    ctx: string,
    split: EvalSplit,
  ): (EvaluationRow & { scores: TaskScoreRow[] }) | null {
    const r = this.db
      .prepare(
        `SELECT * FROM evaluations WHERE variant_id = ? AND context_hash = ? AND split = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(variantId, ctx, split);
    return r ? this.withScores(r) : null;
  }

  private withScores(r: EvalDbRow): EvaluationRow & { scores: TaskScoreRow[] } {
    const scores = this.db
      .prepare('SELECT * FROM task_scores WHERE evaluation_id = ? ORDER BY task_id, rowid')
      .all(r.id)
      .map(
        (s): TaskScoreRow => ({
          taskId: s.task_id,
          score: s.score,
          passed: s.passed === 1,
          verified: s.verified === 1,
          method: s.method,
          costUsd: s.cost_usd,
          flags: parseStringArray(s.flags),
          feedback: s.feedback,
        }),
      );
    return {
      id: r.id,
      variantId: r.variant_id,
      contextHash: r.context_hash,
      split: r.split,
      stage: r.stage,
      suiteVersion: r.suite_version,
      n: r.n,
      meanScore: r.mean_score,
      passes: r.passes,
      verifiedShare: r.verified_share,
      costUsd: r.cost_usd,
      stoppedBy: r.stopped_by,
      createdAt: r.created_at,
      scores,
    };
  }

  // --- held-out quota (single owner of the counter, D12) --------------------
  // A query row is inserted BEFORE its first evaluation runs with `evaluationId: PENDING_EVALUATION`
  // (a sentinel: no schema change) and completed afterwards, so a throw mid-evaluation still spends
  // quota. Joins on `evaluation_id` skip pending rows.

  recordHeldoutQuery(q: HeldoutQueryRow): void {
    this.db
      .prepare(
        `INSERT INTO heldout_queries (id, personality_id, suite_version, variant_id, live_variant_id,
           evaluation_id, wins, reasons, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        q.id,
        q.personalityId,
        q.suiteVersion,
        q.variantId,
        q.liveVariantId,
        q.evaluationId,
        q.wins ? 1 : 0,
        JSON.stringify(q.reasons),
        q.createdAt,
      );
  }

  /**
   * Finish a placeholder query row (`PENDING_EVALUATION`) once its evaluation was recorded, or fix
   * the verdict of an earlier row whose live half has since been measured.
   */
  completeHeldoutQuery(
    id: string,
    evaluationId: string,
    wins: boolean,
    reasons: readonly string[],
  ): void {
    this.db
      .prepare('UPDATE heldout_queries SET evaluation_id = ?, wins = ?, reasons = ? WHERE id = ?')
      .run(evaluationId, wins ? 1 : 0, JSON.stringify(reasons), id);
  }

  /**
   * The NEWEST held-out query of `variantId` whose contender evaluation completed in this exact
   * context and suite version, with that evaluation (scores included) and the live evaluation
   * measured in the same context (null if never stored). The stored `wins` flag is deliberately not
   * a filter: `submitContender` (promotion.ts) re-runs `wins()` on these rows with TODAY's gate, so
   * a later losing query overrides an earlier win and a tightened gate refuses an old one.
   */
  latestHeldout(
    variantId: string,
    contextHash: string,
    suiteVersion: string,
  ): {
    query: HeldoutQueryRow;
    contender: EvaluationRow & { scores: TaskScoreRow[] };
    live: (EvaluationRow & { scores: TaskScoreRow[] }) | null;
  } | null {
    const q = this.db
      .prepare(
        `SELECT q.* FROM heldout_queries q JOIN evaluations e ON e.id = q.evaluation_id
         WHERE q.variant_id = ? AND e.context_hash = ? AND q.suite_version = ?
           AND e.split = 'heldout' AND e.stopped_by = 'complete'
         ORDER BY q.created_at DESC, q.rowid DESC LIMIT 1`,
      )
      .get(variantId, contextHash, suiteVersion);
    if (!q) return null;
    const c = this.db.prepare('SELECT * FROM evaluations WHERE id = ?').get(q.evaluation_id);
    if (!c) return null;
    const l = this.latestEvaluation(q.live_variant_id, contextHash, 'heldout');
    return {
      query: {
        id: q.id,
        personalityId: q.personality_id,
        suiteVersion: q.suite_version,
        variantId: q.variant_id,
        liveVariantId: q.live_variant_id,
        evaluationId: q.evaluation_id,
        wins: q.wins === 1,
        reasons: parseStringArray(q.reasons),
        createdAt: q.created_at,
      },
      contender: this.withScores(c),
      live: l && l.stoppedBy === 'complete' ? l : null,
    };
  }

  quotaUsed(personalityId: string, suiteVersion: string): number {
    const r = this.db
      .prepare(
        'SELECT COUNT(*) AS n FROM heldout_queries WHERE personality_id = ? AND suite_version = ?',
      )
      .get(personalityId, suiteVersion);
    return r.n;
  }

  /** Every row `metrics.ts` (plan 05 F1) needs for one personality, oldest first. */
  metricsInput(personalityId: string, variants: readonly VariantRow[]): MetricsInput {
    const generations = this.db
      .prepare(
        `SELECT g.run_id AS run_id, g.n AS n, g.cost_usd + g.mutator_cost_usd AS cost, g.started_at AS at
         FROM generations g JOIN runs r ON r.id = g.run_id
         WHERE r.personality_id = ? AND g.ended_at IS NOT NULL
         ORDER BY g.started_at, g.rowid`,
      )
      .all(personalityId);
    const heldout = this.db
      .prepare(
        `SELECT q.id AS id, q.variant_id AS variant_id, q.suite_version AS suite_version, q.wins AS wins,
                q.created_at AS at, e.mean_score AS contender,
                (SELECT l.mean_score FROM evaluations l
                 WHERE l.variant_id = q.live_variant_id AND l.context_hash = e.context_hash
                   AND l.split = 'heldout' ORDER BY l.created_at DESC, l.rowid DESC LIMIT 1) AS live
         FROM heldout_queries q JOIN evaluations e ON e.id = q.evaluation_id
         WHERE q.personality_id = ? ORDER BY q.created_at, q.rowid`,
      )
      .all(personalityId);
    return {
      variants,
      generations: generations.map((g) => ({
        runId: g.run_id,
        n: g.n,
        costUsd: g.cost,
        startedAt: g.at,
      })),
      heldout: heldout.map((h) => ({
        queryId: h.id,
        variantId: h.variant_id,
        suiteVersion: h.suite_version,
        wins: h.wins === 1,
        createdAt: h.at,
        contender: h.contender,
        live: h.live,
      })),
    };
  }

  /** Newest held-out contender mean per variant (no variants/generations read: for the lineage view). */
  heldoutMeans(personalityId: string): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT q.variant_id AS variant_id, e.mean_score AS mean_score
         FROM heldout_queries q JOIN evaluations e ON e.id = q.evaluation_id
         WHERE q.personality_id = ? ORDER BY q.created_at, q.rowid`,
      )
      .all(personalityId);
    const out = new Map<string, number>();
    for (const r of rows) out.set(r.variant_id, r.mean_score);
    return out;
  }

  /** Held-out queries per suite version, in order of first use (same rows as `quotaUsedBySuite(metricsInput)`). */
  quotaBySuite(
    personalityId: string,
    max: number,
  ): Array<{ suiteVersion: string; used: number; max: number }> {
    return this.db
      .prepare(
        `SELECT q.suite_version AS suite_version, COUNT(*) AS n
         FROM heldout_queries q JOIN evaluations e ON e.id = q.evaluation_id
         WHERE q.personality_id = ?
         GROUP BY q.suite_version ORDER BY MIN(q.created_at), MIN(q.rowid)`,
      )
      .all(personalityId)
      .map((r) => ({ suiteVersion: r.suite_version, used: r.n, max }));
  }

  /** Every evaluation of one variant, oldest first (the detail panel's scores and cost). */
  evaluationsOf(variantId: string): EvaluationRow[] {
    return this.db
      .prepare('SELECT * FROM evaluations WHERE variant_id = ? ORDER BY created_at, rowid')
      .all(variantId)
      .map(toEvaluation);
  }
}
