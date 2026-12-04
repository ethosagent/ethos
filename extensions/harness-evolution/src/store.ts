// `learning/evolution/archive.db`: the evolution archive (plan 05 D5).
//
// Single writer: `SQLiteEvolutionArchive` is the only code that writes these tables. Only this file and
// `run-suite.ts` (a read helper) open the database; `eval-store.ts` takes only the `Database` type and is
// constructed by the archive over its own connection, which delegates to it (the evaluation and
// held-out section, split out to stay under the size cap). `__tests__/structure.test.ts` pins the imports.
// Row mappers and parsers live in `store-rows.ts`.
//
// Durability: `synchronous = FULL` (an evaluation row is paid-for spend, commits are minutes apart).
// Pinned by `__tests__/store.test.ts` ("durability posture FULL"); listed in .claude/rules/sqlite-durability.md.
// The caller passes a path whose parent directory exists (wiring creates it through Storage).
// Ordered reads tie-break on `rowid`.

import Database, { type Database as Db, migrate } from '@ethosagent/sqlite';
import { EvaluationStore } from './eval-store';
import type { MetricsInput } from './metrics';
import { insertRun, type SuitePaths, suitePathsFor } from './run-suite';
import {
  EVOLUTION_ARCHIVE_SCHEMA,
  EVOLUTION_ARCHIVE_VERSION,
  EVOLUTION_ARCHIVE_MIGRATIONS as MIGRATIONS,
} from './schema';
import { parseManifest, toVariant } from './store-rows';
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
  VariantRow,
  VariantStatus,
} from './types';

export const EVOLUTION_DB_RELATIVE = 'learning/evolution/archive.db';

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

export { PENDING_EVALUATION } from './eval-store';

export class SQLiteEvolutionArchive {
  private readonly db: Db;
  private readonly evals: EvaluationStore;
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
    this.evals = new EvaluationStore(this.db);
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

  /**
   * Highest train alpha in `ctx`; the earliest variant wins a tie. Read-only. Kept although nothing in
   * this repo calls it yet: it is the plan's named interface to plan 06 (`05-harness-evolution.md`, "To 06"
   * line 233); `__tests__/store.test.ts` pins it.
   */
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

  /** Every personality and every blob hash a manifest names: the `harness gc` reference set (gc.ts). */
  blobRefs(): { personalities: string[]; hashes: Set<string> } {
    const rows = this.db.prepare('SELECT personality_id, manifest_json FROM variants').all();
    const hashes = new Set<string>();
    for (const r of rows) {
      for (const h of Object.values(parseManifest(r.manifest_json))) if (h) hashes.add(h);
    }
    return { personalities: [...new Set<string>(rows.map((r) => r.personality_id))], hashes };
  }

  live(personalityId: string): string | null {
    const r = this.db
      .prepare('SELECT variant_id FROM live_pointer WHERE personality_id = ?')
      .get(personalityId);
    return r ? r.variant_id : null;
  }

  // --- evaluations and held-out quota: eval-store.ts (same connection) ------------------------

  recordEvaluation(e: EvaluationRow, scores: readonly TaskScoreRow[]): void {
    this.evals.recordEvaluation(e, scores);
  }

  latestEvaluation(variantId: string, ctx: string, split: EvalSplit) {
    return this.evals.latestEvaluation(variantId, ctx, split);
  }

  recordHeldoutQuery(q: HeldoutQueryRow): void {
    this.evals.recordHeldoutQuery(q);
  }

  completeHeldoutQuery(
    id: string,
    evaluationId: string,
    wins: boolean,
    reasons: readonly string[],
  ): void {
    this.evals.completeHeldoutQuery(id, evaluationId, wins, reasons);
  }

  latestHeldout(variantId: string, contextHash: string, suiteVersion: string) {
    return this.evals.latestHeldout(variantId, contextHash, suiteVersion);
  }

  quotaUsed(personalityId: string, suiteVersion: string): number {
    return this.evals.quotaUsed(personalityId, suiteVersion);
  }

  heldoutMeans(personalityId: string): Map<string, number> {
    return this.evals.heldoutMeans(personalityId);
  }

  quotaBySuite(personalityId: string, max: number) {
    return this.evals.quotaBySuite(personalityId, max);
  }

  /** Every row `metrics.ts` (plan 05 F1) needs for one personality, oldest first. */
  metricsInput(personalityId: string): MetricsInput {
    return this.evals.metricsInput(personalityId, this.variants(personalityId));
  }

  evaluationsOf(variantId: string): EvaluationRow[] {
    return this.evals.evaluationsOf(variantId);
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
