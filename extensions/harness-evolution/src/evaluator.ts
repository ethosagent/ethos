// The evaluation half of a run: materialise a variant, run the suite, add the spend, and archive
// the result as an `evaluations` row (+ task scores). Shared by the generation loop
// (generation.ts) and the held-out step (heldout-step.ts) so spend is counted in one place.
//
// Enforcers, by guarantee (rule 12):
//   - held-out feedback is never stored ... `record` passes `feedback: null` for every split but
//       train, and `SQLiteEvolutionArchive.recordEvaluation` refuses it (R2, store.test.ts).
//   - one spend counter ........... `Evaluator.runCost`, read by `generation.ts` for every budget check.

import type { VariantBlobs } from './blobs';
import { mean } from './climb-support';
import type { ClimbDeps } from './climb-types';
import type { SQLiteEvolutionArchive } from './store';
import type {
  EvalSplit,
  EvalStage,
  EvalSuiteRef,
  EvalSuiteRunReport,
  EvaluationRow,
  TaskScoreRow,
} from './types';

type Files = Record<string, string | null>;

export class Evaluator<TLoop = unknown> {
  /** Cumulative suite plus mutator spend of this run, USD. */
  runCost = 0;

  constructor(
    private readonly p: {
      deps: ClimbDeps<TLoop>;
      archive: SQLiteEvolutionArchive;
      blobs: VariantBlobs;
      personalityId: string;
      personalityDir: string;
      suite: EvalSuiteRef;
      trainCtx: string;
      heldoutCtx: string;
      concurrency: number;
      signal?: AbortSignal;
      newId: () => string;
      now: () => string;
    },
  ) {}

  async run(
    variantId: string,
    files: Files,
    split: EvalSplit,
    ids: readonly string[] | undefined,
    maxCostUsd: number,
  ): Promise<EvalSuiteRunReport> {
    const { deps, blobs, suite } = this.p;
    const variant = await blobs.materialize({
      variantId,
      personalityId: this.p.personalityId,
      personalityDir: this.p.personalityDir,
      files,
    });
    const report = await deps.suite.run({
      suite,
      split,
      ...(ids ? { taskIds: ids } : {}),
      loopFactory: deps.loopFactory,
      variant,
      maxCostUsd: Math.max(0, maxCostUsd),
      concurrency: this.p.concurrency,
      ...(this.p.signal ? { signal: this.p.signal } : {}),
    });
    this.runCost += report.totalCostUsd;
    return report;
  }

  record(
    variantId: string,
    report: EvalSuiteRunReport,
    split: EvalSplit,
    stage: EvalStage,
  ): EvaluationRow {
    const n = report.scores.length;
    const row: EvaluationRow = {
      id: this.p.newId(),
      variantId,
      contextHash: split === 'train' ? this.p.trainCtx : this.p.heldoutCtx,
      split,
      stage,
      suiteVersion: this.p.suite.version,
      n,
      meanScore: mean(report.scores.map((s) => s.score)),
      passes: report.scores.filter((s) => s.passed).length,
      verifiedShare: n === 0 ? 0 : report.scores.filter((s) => s.verified).length / n,
      costUsd: report.totalCostUsd,
      stoppedBy: report.stoppedBy,
      createdAt: this.p.now(),
    };
    const scores: TaskScoreRow[] = report.scores.map((s) => ({
      taskId: s.taskId,
      score: s.score,
      passed: s.passed,
      verified: s.verified,
      method: s.method,
      costUsd: s.costUsd,
      flags: s.flags,
      feedback: split === 'train' ? s.feedback : null,
    }));
    this.p.archive.recordEvaluation(row, scores);
    return row;
  }
}
