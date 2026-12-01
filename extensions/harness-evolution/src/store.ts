// `learning/evolution/archive.db`: the evolution archive (plan 05 D5).
//
// Single writer: `SQLiteEvolutionArchive` is the only code that writes these tables. LIMITATION:
// no test pins that yet (the structural `no-live-writes.test.ts` from the plan's enforcement map
// is scheduled with Task C4); today it holds because this is the only module importing
// `@ethosagent/sqlite` in the package.
//
// Durability: `synchronous = FULL`. An evaluation row is paid-for spend and nothing recomputes
// it for free; commits are one per evaluation, minutes apart. Pinned by `__tests__/store.test.ts`
// ("durability posture FULL") and listed in .claude/rules/sqlite-durability.md.
//
// The caller passes a path whose parent directory exists (wiring creates it through Storage);
// this package imports no `node:fs`. Ordered reads tie-break on `rowid`.

import Database, { type Database as Db, migrate } from '@ethosagent/sqlite';
import type { MetricsInput } from './metrics';
import { insertRun, type SuitePaths, suitePathsFor } from './run-suite';
import {
  EVOLUTION_ARCHIVE_SCHEMA,
  EVOLUTION_ARCHIVE_VERSION,
  EVOLUTION_ARCHIVE_MIGRATIONS as MIGRATIONS,
} from './schema';
import { assertVariantPath, CONFIG_ALLOWLIST } from './surface';
import type {
  EvalSplit,
  EvaluationRow,
  GenerationRow,
  GenerationTotals,
  HeldoutQueryRow,
  MutationOp,
  PromotionState,
  RunRow,
  RunSummaryRow,
  StopReason,
  TaskScoreRow,
  VariantManifest,
  VariantRelPath,
  VariantRow,
  VariantStatus,
} from './types';

export const EVOLUTION_DB_RELATIVE = 'learning/evolution/archive.db';

const OP_KINDS: ReadonlySet<string> = new Set([
  'expression.rewrite',
  'toolset.remove',
  'toolset.restore',
  'skill.rewrite',
  'skill.create',
  'skill.remove',
  'config.set',
]);

/** SQL for "a valid child": passed the surface check and the smoke stage (D8). */
const VALID_CHILD =
  "c.status IN ('admitted','rejected') AND COALESCE(c.status_reason, '') <> 'smoke'";
const TRAIN_ALPHA_STAGES = "('full','reanchor')";

export interface EligibleVariant extends VariantRow {
  alpha: number;
  children: number;
}

export interface ArchiveOptions {
  /** ISO timestamp source for `ended_at` / `updated_at`; injectable for tests. */
  now?: () => string;
}

interface VariantDbRow {
  id: string;
  personality_id: string;
  parent_id: string | null;
  epoch: number;
  origin: VariantRow['origin'];
  manifest_json: string;
  op_json: string | null;
  status: VariantStatus;
  status_reason: string | null;
  tool_bucket: number | null;
  prompt_bucket: number | null;
  static_prompt_bytes: number | null;
  run_id: string | null;
  generation: number | null;
  promotion_state: PromotionState;
  candidate_id: string | null;
  created_at: string;
}

interface EvalDbRow {
  id: string;
  variant_id: string;
  context_hash: string;
  split: EvaluationRow['split'];
  stage: EvaluationRow['stage'];
  suite_version: string;
  n: number;
  mean_score: number;
  passes: number;
  verified_share: number;
  cost_usd: number;
  stopped_by: string;
  created_at: string;
}

/** `heldout_queries.evaluation_id` of a query whose evaluation has not been recorded yet. */
export const PENDING_EVALUATION = '';

export class SQLiteEvolutionArchive {
  private readonly db: Db;
  private readonly now: () => string;

  constructor(dbPath: string, opts: ArchiveOptions = {}) {
    this.now = opts.now ?? (() => new Date().toISOString());
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = FULL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    migrate(this.db, {
      name: 'harness-evolution',
      targetVersion: EVOLUTION_ARCHIVE_VERSION,
      baseline: EVOLUTION_ARCHIVE_SCHEMA,
      migrations: MIGRATIONS,
    });
  }

  /** The open connection, for diagnostics and the store's own tests. */
  get database(): Db {
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  // --- runs and generations -------------------------------------------------

  startRun(row: RunRow): void {
    insertRun(this.db, row);
  }

  /** The suite files of the run that recorded `variantId`'s newest held-out query (run-suite.ts). */
  suitePathsFor(variantId: string): SuitePaths | null {
    return suitePathsFor(this.db, variantId);
  }

  endRun(id: string, stop: StopReason, costUsd: number): void {
    this.db
      .prepare('UPDATE runs SET stop_reason = ?, cost_usd = ?, ended_at = ? WHERE id = ?')
      .run(stop, costUsd, this.now(), id);
  }

  startGeneration(row: GenerationRow): void {
    this.db
      .prepare(
        `INSERT INTO generations (run_id, n, parent_ids, children, admitted, cost_usd, mutator_cost_usd, started_at)
         VALUES (?, ?, ?, 0, 0, 0, 0, ?)`,
      )
      .run(row.runId, row.n, JSON.stringify(row.parentIds), row.startedAt);
  }

  endGeneration(runId: string, n: number, t: GenerationTotals): void {
    this.db
      .prepare(
        `UPDATE generations SET children = ?, admitted = ?, cost_usd = ?, mutator_cost_usd = ?, ended_at = ?
         WHERE run_id = ? AND n = ?`,
      )
      .run(t.children, t.admitted, t.costUsd, t.mutatorCostUsd, t.endedAt, runId, n);
  }

  // --- variants -------------------------------------------------------------

  /** Idempotent by id (a dedupe hit never overwrites the archived row). Maintains `clade_counts`. */
  insertVariant(row: VariantRow): { inserted: boolean } {
    return this.db.transaction(() => {
      const res = this.db
        .prepare(
          `INSERT INTO variants
             (id, personality_id, parent_id, epoch, origin, manifest_json, op_json, status, status_reason,
              tool_bucket, prompt_bucket, static_prompt_bytes, run_id, generation, promotion_state,
              candidate_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .run(
          row.id,
          row.personalityId,
          row.parentId,
          row.epoch,
          row.origin,
          JSON.stringify(row.manifest),
          row.op === null ? null : JSON.stringify(row.op),
          row.status,
          row.statusReason,
          row.toolBucket,
          row.promptBucket,
          row.staticPromptBytes,
          row.runId,
          row.generation,
          row.promotionState,
          row.candidateId,
          row.createdAt,
        );
      if (res.changes === 0) return { inserted: false };
      const admitted = row.status === 'admitted' ? 1 : 0;
      const bump = this.db.prepare(
        `INSERT INTO clade_counts (variant_id, descendants, admitted_descendants) VALUES (?, 1, ?)
         ON CONFLICT(variant_id) DO UPDATE SET
           descendants = descendants + 1, admitted_descendants = admitted_descendants + excluded.admitted_descendants`,
      );
      const parentOf = this.db.prepare('SELECT parent_id FROM variants WHERE id = ?');
      let ancestor = row.parentId;
      const seen = new Set<string>();
      while (ancestor !== null && !seen.has(ancestor)) {
        seen.add(ancestor);
        bump.run(ancestor, admitted);
        const next = parentOf.get(ancestor);
        ancestor = next ? next.parent_id : null;
      }
      return { inserted: true };
    })();
  }

  getVariant(id: string): VariantRow | null {
    const r = this.db.prepare('SELECT * FROM variants WHERE id = ?').get(id);
    return r ? toVariant(r) : null;
  }

  /**
   * Up to `limit` variants whose id starts with `prefix`, optionally within `personalityIds`.
   * `GLOB` with the pattern metacharacters of `prefix` escaped, so it is a literal prefix.
   */
  variantsByPrefix(prefix: string, personalityIds?: readonly string[], limit = 2): VariantRow[] {
    const pattern = `${prefix.replace(/[*?[]/g, (c) => `[${c}]`)}*`;
    const params: Array<string | number> = [pattern];
    let scope = '';
    if (personalityIds) {
      if (personalityIds.length === 0) return [];
      scope = ` AND personality_id IN (${personalityIds.map(() => '?').join(', ')})`;
      params.push(...personalityIds);
    }
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM variants WHERE id GLOB ?${scope} ORDER BY created_at, rowid LIMIT ?`)
      .all(...params);
    return rows.map(toVariant);
  }

  variants(
    personalityId: string,
    filter?: { status?: VariantStatus[]; epoch?: number },
  ): VariantRow[] {
    const where = ['personality_id = ?'];
    const params: Array<string | number> = [personalityId];
    if (filter?.status && filter.status.length > 0) {
      where.push(`status IN (${filter.status.map(() => '?').join(', ')})`);
      params.push(...filter.status);
    }
    if (filter?.epoch !== undefined) {
      where.push('epoch = ?');
      params.push(filter.epoch);
    }
    const rows = this.db
      .prepare(`SELECT * FROM variants WHERE ${where.join(' AND ')} ORDER BY created_at, rowid`)
      .all(...params);
    return rows.map(toVariant);
  }

  /** Root first, `id` last. Empty when `id` is unknown. */
  lineage(id: string): VariantRow[] {
    const chain: VariantRow[] = [];
    const seen = new Set<string>();
    let cursor: string | null = id;
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor);
      const row = this.getVariant(cursor);
      if (!row) break;
      chain.push(row);
      cursor = row.parentId;
    }
    return chain.reverse();
  }

  /**
   * `id` and its ancestors, root first, `id` last (one recursive query). Empty when `id` is unknown.
   * Unlike `lineage` it reads only `id` and `parent_id`, not whole rows.
   */
  ancestorIds(id: string): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE chain(id, parent_id, depth) AS (
           SELECT id, parent_id, 0 FROM variants WHERE id = ?
           UNION ALL
           SELECT v.id, v.parent_id, chain.depth + 1 FROM variants v JOIN chain ON v.id = chain.parent_id
           WHERE chain.depth < 100000
         ) SELECT id FROM chain ORDER BY depth DESC`,
      )
      .all(id);
    return rows.map((r) => r.id);
  }

  /**
   * Roots and admitted variants that have a train evaluation (full or reanchor) in `ctx`, with
   * the latest such mean score as `alpha` and their valid-child count. Rows measured under
   * another context never appear (R11).
   */
  eligible(personalityId: string, ctx: string): EligibleVariant[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT v.*, v.rowid AS _row,
             (SELECT e.mean_score FROM evaluations e
               WHERE e.variant_id = v.id AND e.context_hash = ? AND e.split = 'train'
                 AND e.stage IN ${TRAIN_ALPHA_STAGES} AND e.stopped_by = 'complete'
               ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AS alpha,
             (SELECT COUNT(*) FROM variants c WHERE c.parent_id = v.id AND ${VALID_CHILD}) AS children
           FROM variants v
           WHERE v.personality_id = ? AND v.status IN ('root','admitted')
         ) WHERE alpha IS NOT NULL ORDER BY created_at, _row`,
      )
      .all(ctx, personalityId);
    return rows.map((r) => ({ ...toVariant(r), alpha: r.alpha, children: r.children }));
  }

  /** Valid children per parent (passed surface and smoke), for parent selection. */
  childCounts(personalityId: string): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT c.parent_id AS parent_id, COUNT(*) AS n FROM variants c
         WHERE c.personality_id = ? AND c.parent_id IS NOT NULL AND ${VALID_CHILD}
         GROUP BY c.parent_id`,
      )
      .all(personalityId);
    return new Map(rows.map((r) => [r.parent_id, r.n]));
  }

  /** Children of `parentId`, newest first, with the train alpha delta against the parent. */
  recentOps(
    parentId: string,
    limit: number,
  ): Array<{ op: MutationOp; status: VariantStatus; reason: string | null; delta: number | null }> {
    const rows = this.db
      .prepare(
        `SELECT * FROM variants WHERE parent_id = ? AND op_json IS NOT NULL
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(parentId, limit);
    return rows.map((r) => {
      const v = toVariant(r);
      const own = this.latestAlpha(v.id, null);
      const base = own === null ? null : this.latestAlpha(parentId, own.ctx);
      return {
        op: v.op as MutationOp,
        status: v.status,
        reason: v.statusReason,
        delta: own !== null && base !== null ? own.alpha - base.alpha : null,
      };
    });
  }

  /** Latest train alpha (complete full or reanchor evaluation); `ctx` null = any context. */
  latestAlpha(variantId: string, ctx: string | null): { alpha: number; ctx: string } | null {
    const r = this.db
      .prepare(
        `SELECT mean_score, context_hash FROM evaluations
         WHERE variant_id = ? AND split = 'train' AND stage IN ${TRAIN_ALPHA_STAGES}
           AND stopped_by = 'complete'
           AND (? IS NULL OR context_hash = ?)
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(variantId, ctx, ctx);
    return r ? { alpha: r.mean_score, ctx: r.context_hash } : null;
  }

  /** `latestAlpha(id, null)` for every variant of `personalityId` that has one, in one query. */
  latestAlphas(personalityId: string): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT e.variant_id AS variant_id, e.mean_score AS mean_score
         FROM evaluations e JOIN variants v ON v.id = e.variant_id
         WHERE v.personality_id = ? AND e.split = 'train' AND e.stage IN ${TRAIN_ALPHA_STAGES}
           AND e.stopped_by = 'complete'
         ORDER BY e.created_at, e.rowid`,
      )
      .all(personalityId);
    const alphas = new Map<string, number>();
    for (const r of rows) alphas.set(r.variant_id, r.mean_score);
    return alphas;
  }

  /** Highest train alpha in `ctx`; the earliest variant wins a tie. Read-only, offered to 06. */
  best(personalityId: string, ctx: string): VariantRow | null {
    let top: EligibleVariant | null = null;
    for (const v of this.eligible(personalityId, ctx)) {
      if (top === null || v.alpha > top.alpha) top = v;
    }
    if (top === null) return null;
    const { alpha: _alpha, children: _children, ...row } = top;
    return row;
  }

  setPromotionState(variantId: string, state: PromotionState, candidateId: string | null): void {
    this.db
      .prepare('UPDATE variants SET promotion_state = ?, candidate_id = ? WHERE id = ?')
      .run(state, candidateId, variantId);
  }

  setLive(personalityId: string, variantId: string, at: string): void {
    this.db
      .prepare(
        `INSERT INTO live_pointer (personality_id, variant_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(personality_id) DO UPDATE SET variant_id = excluded.variant_id, updated_at = excluded.updated_at`,
      )
      .run(personalityId, variantId, at);
  }

  live(personalityId: string): string | null {
    const r = this.db
      .prepare('SELECT variant_id FROM live_pointer WHERE personality_id = ?')
      .get(personalityId);
    return r ? r.variant_id : null;
  }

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
  metricsInput(personalityId: string): MetricsInput {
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
      variants: this.variants(personalityId),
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

  /** Every evaluation of one variant, oldest first (the detail panel's scores and cost). */
  evaluationsOf(variantId: string): EvaluationRow[] {
    return this.db
      .prepare('SELECT * FROM evaluations WHERE variant_id = ? ORDER BY created_at, rowid')
      .all(variantId)
      .map(toEvaluation);
  }

  /** Runs of one personality, newest first. */
  runs(personalityId: string): RunSummaryRow[] {
    return this.db
      .prepare(
        `SELECT id, epoch_root_id, started_at, ended_at, stop_reason, cost_usd FROM runs
         WHERE personality_id = ? ORDER BY started_at DESC, rowid DESC`,
      )
      .all(personalityId)
      .map((r) => ({
        id: r.id,
        epochRootId: r.epoch_root_id,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        stopReason: r.stop_reason,
        costUsd: r.cost_usd,
      }));
  }
}

// --- row mapping (own STRICT tables; JSON columns are validated, not cast) ----

function toVariant(r: VariantDbRow): VariantRow {
  return {
    id: r.id,
    personalityId: r.personality_id,
    parentId: r.parent_id,
    epoch: r.epoch,
    origin: r.origin,
    manifest: parseManifest(r.manifest_json),
    op: r.op_json === null ? null : parseOp(r.op_json),
    status: r.status,
    statusReason: r.status_reason,
    toolBucket: r.tool_bucket,
    promptBucket: r.prompt_bucket,
    staticPromptBytes: r.static_prompt_bytes,
    runId: r.run_id,
    generation: r.generation,
    promotionState: r.promotion_state,
    candidateId: r.candidate_id,
    createdAt: r.created_at,
  };
}

function toEvaluation(r: EvalDbRow): EvaluationRow {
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
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseManifest(text: string): VariantManifest['files'] {
  // Every key is vetted by `assertVariantPath`, so the map holds only allowlisted paths.
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw new Error('archive: manifest_json is not an object');
  const files: Record<VariantRelPath, string | null> = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    assertVariantPath(k);
    if (v !== null && typeof v !== 'string')
      throw new Error(`archive: manifest entry ${k} is invalid`);
    files[k] = v;
  }
  return files;
}

function parseOp(text: string): MutationOp {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || typeof raw.kind !== 'string' || !OP_KINDS.has(raw.kind)) {
    throw new Error('archive: op_json is not a MutationOp');
  }
  const bad = (what: string): never => {
    throw new Error(`archive: op_json ${String(raw.kind)}: invalid ${what}`);
  };
  const rationale = typeof raw.rationale === 'string' ? raw.rationale : bad('rationale');
  const file = (): VariantRelPath => {
    if (typeof raw.file !== 'string') return bad('file');
    assertVariantPath(raw.file);
    return raw.file;
  };
  const str = (key: 'text' | 'content' | 'value'): string => {
    const v = raw[key];
    return typeof v === 'string' ? v : bad(key);
  };
  const tools = (): string[] => {
    const v = raw.tools;
    return Array.isArray(v) && v.every((t): t is string => typeof t === 'string')
      ? v
      : bad('tools');
  };
  switch (raw.kind) {
    case 'expression.rewrite':
      return { kind: raw.kind, text: str('text'), rationale };
    case 'toolset.remove':
    case 'toolset.restore':
      return { kind: raw.kind, tools: tools(), rationale };
    case 'skill.rewrite':
    case 'skill.create':
      return { kind: raw.kind, file: file(), content: str('content'), rationale };
    case 'skill.remove':
      return { kind: raw.kind, file: file(), rationale };
    case 'config.set': {
      const key = CONFIG_ALLOWLIST.find((k) => k === raw.key);
      if (key === undefined) return bad('key');
      return { kind: raw.kind, key, value: str('value'), rationale };
    }
    default:
      return bad('kind');
  }
}

function parseStringArray(text: string): string[] {
  const raw: unknown = JSON.parse(text);
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}
