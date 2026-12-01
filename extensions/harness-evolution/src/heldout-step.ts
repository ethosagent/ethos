// The held-out step of a run (plan 05 D12): evaluate the best contenders against live on the
// held-out split, apply `wins`, and record every query. The gate itself is pure (heldout.ts); this
// file owns the spending order.
//
// Enforcers, by guarantee (rule 12):
//   - every started query is recorded ... `archive.recordHeldoutQuery` inserts a placeholder row
//       (`PENDING_EVALUATION`) BEFORE the first `ev.run`, completed by `archive.completeHeldoutQuery`,
//       so a budget stop, a throw inside the suite or a failed score write still spends quota;
//       climb.test.ts "the held-out quota is spent even when ...", heldout-step tests "a suite that
//       throws on held-out still spends quota", "a failed score write still spends quota".
//   - quota (R8) ..................... `heldoutAllowance`, fed `archive.quotaUsed`; heldout.test.ts "R8 ...".
//   - live held-out cached per context ... `archive.latestEvaluation(liveId, heldoutCtx, 'heldout')`;
//       generation.test.ts "live held-out is evaluated once per context".
//   - a known result costs no quota ... stored evaluations in this context are reused; a stored
//       contender result with no live result evaluates live only, with no new query row and no quota
//       (generation.test.ts "a stored contender result is reused, only live is evaluated").
//   - the shown verdict is what `send` accepts ... both read `archive.latestHeldout` and judge with `wins`.
//   - the win is bound to context and suite ... the query row's evaluation carries `heldoutCtx`, and
//       `heldoutWin` (store.ts) re-checks it on `send`.

import type { VariantBlobs } from './blobs';
import type { HeldoutResult } from './climb-types';
import {
  type HeldoutEval,
  type HeldoutGateConfig,
  heldoutAllowance,
  unverifiedHint,
  wins,
} from './heldout';
import { type EligibleVariant, PENDING_EVALUATION, type SQLiteEvolutionArchive } from './store';
import type { EvalSplit, EvalStage, EvalSuiteRunReport, EvaluationRow } from './types';

type Files = Record<string, string | null>;
type StoredEval = EvaluationRow & { scores: HeldoutEval['scores'] };

/** The slice of `Evaluator` this step uses (structural, so any loop type fits). */
export interface HeldoutEvaluator {
  runCost: number;
  run(
    variantId: string,
    files: Files,
    split: EvalSplit,
    ids: readonly string[] | undefined,
    maxCostUsd: number,
  ): Promise<EvalSuiteRunReport>;
  record(
    variantId: string,
    report: EvalSuiteRunReport,
    split: EvalSplit,
    stage: EvalStage,
  ): EvaluationRow;
}

export interface HeldoutStepEnv {
  archive: SQLiteEvolutionArchive;
  blobs: VariantBlobs;
  ev: HeldoutEvaluator;
  personalityId: string;
  suiteVersion: string;
  heldoutCtx: string;
  liveId: string;
  liveFiles: Files;
  /** Admitted variants worth a held-out query, best train score first. */
  contenders: readonly EligibleVariant[];
  gate: HeldoutGateConfig;
  perRun: number;
  maxPerVersion: number;
  maxCostUsdPerRun: number;
  aborted(): boolean;
  newId(): string;
  now(): string;
}

export async function runHeldoutStep(env: HeldoutStepEnv): Promise<HeldoutResult[]> {
  const { archive, ev, heldoutCtx, liveId } = env;
  const results: HeldoutResult[] = [];
  let used = 0;

  const complete = (r: StoredEval | null): StoredEval | null =>
    r && r.stoppedBy === 'complete' ? r : null;
  const latest = (id: string): StoredEval | null =>
    complete(archive.latestEvaluation(id, heldoutCtx, 'heldout'));
  const verdictOf = (variantId: string, cand: StoredEval, lv: StoredEval): HeldoutResult => {
    const v = wins(cand, lv, env.gate);
    const hint = unverifiedHint(v.reasons);
    return {
      variantId,
      liveVariantId: liveId,
      wins: v.wins,
      reasons: v.reasons,
      notes: v.notes,
      ...(hint ? { hint } : {}),
      candidateMean: cand.meanScore,
      liveMean: lv.meanScore,
      n: cand.n,
    };
  };
  const evaluate = async (variantId: string, files: Files) => {
    const report = await ev.run(
      variantId,
      files,
      'heldout',
      undefined,
      env.maxCostUsdPerRun - ev.runCost,
    );
    return {
      complete: report.stoppedBy === 'complete',
      row: ev.record(variantId, report, 'heldout', 'heldout'),
    };
  };

  const reasonsOf = (v: HeldoutResult): string[] => (v.wins ? v.notes : v.reasons);

  for (const c of env.contenders) {
    // The newest completed query for this variant is what `send` judges (promotion.ts).
    const stored = archive.latestHeldout(c.id, heldoutCtx, env.suiteVersion);
    if (stored?.live) {
      results.push(verdictOf(c.id, stored.contender, stored.live));
      continue;
    }
    if (stored) {
      // Contender measured, live not: evaluate live only. Not a contender query: no quota.
      if (env.aborted() || ev.runCost >= env.maxCostUsdPerRun) break;
      const lv = await evaluate(liveId, env.liveFiles);
      const live = lv.complete ? latest(liveId) : null;
      if (!live) continue;
      const result = verdictOf(c.id, stored.contender, live);
      archive.completeHeldoutQuery(
        stored.query.id,
        stored.query.evaluationId,
        result.wins,
        reasonsOf(result),
      );
      results.push(result);
      continue;
    }
    const allowance = heldoutAllowance({
      perRun: env.perRun,
      usedThisRun: used,
      maxPerVersion: env.maxPerVersion,
      usedThisVersion: archive.quotaUsed(env.personalityId, env.suiteVersion),
    });
    if (allowance <= 0 || env.aborted() || ev.runCost >= env.maxCostUsdPerRun) break;
    used++;

    const queryId = env.newId();
    archive.recordHeldoutQuery({
      id: queryId,
      personalityId: env.personalityId,
      suiteVersion: env.suiteVersion,
      variantId: c.id,
      liveVariantId: liveId,
      evaluationId: PENDING_EVALUATION,
      wins: false,
      reasons: ['started'],
      createdAt: env.now(),
    });
    const cand = await evaluate(c.id, await env.blobs.load(c.manifest));
    archive.completeHeldoutQuery(queryId, cand.row.id, false, ['incomplete']);
    let finished = cand.complete;
    if (finished && !latest(liveId)) finished = (await evaluate(liveId, env.liveFiles)).complete;
    const candRow = latest(c.id);
    const liveRow = latest(liveId);
    const result = finished && candRow && liveRow ? verdictOf(c.id, candRow, liveRow) : null;
    if (result) {
      archive.completeHeldoutQuery(queryId, cand.row.id, result.wins, reasonsOf(result));
      results.push(result);
    }
  }
  return results;
}
