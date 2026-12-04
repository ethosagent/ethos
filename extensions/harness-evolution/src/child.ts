// One proposal of the search loop: ask the mutator for an op (`propose`), then archive and evaluate
// the child it describes (`evaluateChild`). Split out of generation.ts; the loop passes everything
// these two need in one explicit `ChildContext`, so nothing here closes over loop locals.
//
// Enforcers, by guarantee (rule 12) are the ones listed in generation.ts: surface check before
// variant checks (`checkVariant`), dedupe by variant id, smoke prunes before the full run, a refused
// secret is never stored (`redactOp`, no `blobs.put`), budgets re-checked per evaluation.

import { type AdmissionPeer, admit } from './admission';
import { mean, redactOp, renderOutcome, storedReport } from './climb-support';
import type { ClimbDeps, GenerationOutcome } from './climb-types';
import type { EligibleView } from './eligible-view';
import type { Evaluator } from './evaluator';
import { applyOp, VariantOpError, variantIdOf } from './manifest';
import {
  buildMutatorInput,
  type RecentOp,
  type TrainReport,
  type TrainTask,
} from './mutator-input';
import type { EligibleVariant } from './store';
import { descriptorOf } from './surface';
import type {
  EvalSuiteRef,
  EvalSuiteRunReport,
  MutationOp,
  StopReason,
  VariantManifest,
  VariantRow,
} from './types';
import { checkVariant } from './variant-check';

const MUTATOR_TRIES = 2;
const SMOKE_TOLERANCE = 0.2;

export type Files = Record<string, string | null>;
export type Outcome = Omit<GenerationOutcome, 'n' | 'parentId' | 'parentAlpha'>;

/** What one proposal came to; `stop` ends the run, `endGeneration` ends only this generation. */
export interface ChildResult {
  outcome: Outcome;
  stop?: StopReason;
  endGeneration?: boolean;
}

/** Everything a proposal needs, fixed for the life of a run. */
export interface ChildContext<TLoop> {
  deps: ClimbDeps<TLoop>;
  evaluator: Evaluator<TLoop>;
  view: EligibleView;
  personalityId: string;
  epoch: number;
  runId: string;
  now: () => string;
  suite: EvalSuiteRef;
  /** The train context hash scores are comparable within. */
  ctx: string;
  taskIds: readonly string[];
  trainTasks: readonly TrainTask[];
  smokeIds: readonly string[];
  smokeSet: ReadonlySet<string>;
  epochRootFiles: Files;
  hasSkillsDir: boolean;
  /** v1: Pareto/cell admission and a budget stop that ends only the generation. False = the v0 climb. */
  openEnded: boolean;
  maxCostUsdPerRun: number;
  maxCostUsdPerGeneration: number;
  aborted(): boolean;
  /** Full train reports of this run, by variant id (a child's, and a re-anchored one's). */
  reports: Map<string, EvalSuiteRunReport>;
}

/** The parent's score on the smoke subset (its full alpha when none of those tasks were stored). */
function parentSmokeAlpha<TLoop>(c: ChildContext<TLoop>, parent: EligibleVariant): number {
  const xs = [...c.view.scoresOf(parent.id)].filter(([t]) => c.smokeSet.has(t)).map(([, s]) => s);
  return xs.length > 0 ? mean(xs) : parent.alpha;
}

/**
 * Apply `op` to the parent, run the checks and the staged evaluation; archive the child and say what
 * came of it. `stop` is set when the run must end, `endGeneration` when only this generation's budget
 * is spent.
 */
export async function evaluateChild<TLoop>(
  c: ChildContext<TLoop>,
  g: {
    n: number;
    parent: EligibleVariant;
    parentFiles: Files;
    op: MutationOp;
    genStartCost: number;
  },
): Promise<ChildResult> {
  const { deps, evaluator, view, personalityId: pid } = c;
  const { archive, blobs } = deps;
  const { n, parent, parentFiles, op } = g;
  let childFiles: Files;
  try {
    childFiles = applyOp(parentFiles, op);
  } catch (err) {
    if (!(err instanceof VariantOpError)) throw err;
    deps.onError?.(err);
    return { outcome: { childId: null, outcome: 'op_error', alpha: null, reason: err.message } };
  }

  const childHashes = blobs.hashesOf(childFiles);
  const manifest: VariantManifest = { personalityId: pid, files: childHashes };
  const childId = variantIdOf(manifest);
  if (archive.getVariant(childId)) {
    return { outcome: { childId, outcome: 'dedupe', alpha: null, reason: 'already archived' } };
  }

  const base: Omit<VariantRow, 'status' | 'statusReason' | 'op'> = {
    id: childId,
    personalityId: pid,
    parentId: parent.id,
    epoch: c.epoch,
    origin: 'mutation',
    manifest: childHashes,
    ...descriptorOf(childFiles),
    runId: c.runId,
    generation: n,
    promotionState: 'none',
    candidateId: null,
    createdAt: c.now(),
  };

  const checked = await checkVariant({
    epochRoot: c.epochRootFiles,
    child: childFiles,
    hasSkillsDir: c.hasSkillsDir,
    textChecks: deps.textChecks,
    checks: deps.checks,
    personalityId: pid,
  });
  const leaky = !checked.ok && checked.leaky;
  if (!leaky) await blobs.put(childFiles);
  if (!checked.ok) {
    const reason = `${checked.stage}: ${checked.code} (${checked.detail})`;
    archive.insertVariant({
      ...base,
      op: leaky ? redactOp(op, deps.redact) : op,
      status: 'invalid',
      statusReason: reason,
    });
    return { outcome: { childId, outcome: 'invalid', alpha: null, reason } };
  }

  const allowance = (): number =>
    Math.min(
      c.maxCostUsdPerRun - evaluator.runCost,
      c.maxCostUsdPerGeneration - (evaluator.runCost - g.genStartCost),
    );
  /** An evaluation that did not complete: the child is kept as `deferred`. */
  const defer = (reports: Array<[EvalSuiteRunReport, 'smoke' | 'full']>): ChildResult => {
    const last = reports[reports.length - 1]?.[0];
    const why = last?.stoppedBy === 'error' ? 'eval_error' : 'budget';
    archive.insertVariant({ ...base, op, status: 'deferred', statusReason: why });
    for (const [r, stage] of reports) evaluator.record(childId, r, 'train', stage);
    const runOver = evaluator.runCost >= c.maxCostUsdPerRun;
    const stop: StopReason | undefined =
      why === 'eval_error'
        ? c.aborted()
          ? 'aborted'
          : 'error'
        : !c.openEnded || runOver
          ? 'budget'
          : undefined;
    return {
      outcome: { childId, outcome: 'deferred', alpha: null, reason: why },
      ...(stop ? { stop } : { endGeneration: true }),
    };
  };

  // A child proposed after its generation's budget is gone is archived, not evaluated.
  if (c.openEnded && allowance() <= 0) return defer([]);

  const staged: Array<[EvalSuiteRunReport, 'smoke' | 'full']> = [];
  if (c.smokeIds.length > 0) {
    const smoke = await evaluator.run(childId, childFiles, 'train', c.smokeIds, allowance());
    staged.push([smoke, 'smoke']);
    if (smoke.stoppedBy !== 'complete') return defer(staged);
    if (mean(smoke.scores.map((s) => s.score)) < parentSmokeAlpha(c, parent) - SMOKE_TOLERANCE) {
      archive.insertVariant({ ...base, op, status: 'rejected', statusReason: 'smoke' });
      evaluator.record(childId, smoke, 'train', 'smoke');
      return { outcome: { childId, outcome: 'rejected', alpha: null, reason: 'smoke' } };
    }
  }

  const full = await evaluator.run(childId, childFiles, 'train', c.taskIds, allowance());
  staged.push([full, 'full']);
  if (full.stoppedBy !== 'complete') return defer(staged);
  c.reports.set(childId, full);
  const alpha = mean(full.scores.map((s) => s.score));
  const peers: AdmissionPeer[] = c.openEnded
    ? view.all().map((e) => ({
        alpha: e.alpha,
        scores: view.scoresOf(e.id),
        toolBucket: e.toolBucket,
        promptBucket: e.promptBucket,
      }))
    : [];
  const reason = admit({
    childAlpha: alpha,
    parentAlpha: parent.alpha,
    trainTasks: c.taskIds.length,
    childScores: new Map(full.scores.map((s) => [s.taskId, s.score])),
    childCell: { toolBucket: base.toolBucket ?? 0, promptBucket: base.promptBucket ?? 0 },
    peers,
    openEnded: c.openEnded,
  });
  archive.insertVariant({
    ...base,
    op,
    status: reason ? 'admitted' : 'rejected',
    statusReason: reason ?? 'no_gain',
  });
  for (const [r, stage] of staged) evaluator.record(childId, r, 'train', stage);
  if (reason) view.invalidate(); // the only way a child joins the eligible set
  return {
    outcome: {
      childId,
      outcome: reason ? 'admitted' : 'rejected',
      alpha,
      reason: reason ?? 'no_gain',
    },
  };
}

/** Ask the mutator (at most `MUTATOR_TRIES`) for one op on `parent`, counting its spend. */
export async function propose<TLoop>(
  c: ChildContext<TLoop>,
  parent: EligibleVariant,
  parentFiles: Files,
): Promise<MutationOp | null> {
  const { deps, evaluator } = c;
  const stored = c.reports.get(parent.id);
  const trainReport: TrainReport = stored
    ? { ...stored, split: 'train' }
    : storedReport(deps.archive, parent.id, c.ctx, c.suite);
  const recent: RecentOp[] = deps.archive.recentOps(parent.id, 5).map((r) => ({
    op: r.op,
    outcome: renderOutcome(r),
  }));
  const input = buildMutatorInput({
    variantId: parent.id,
    files: parentFiles,
    epochRootFiles: c.epochRootFiles,
    trainReport,
    trainTasks: c.trainTasks,
    recentOps: recent,
    ...(deps.lockedSkills ? { lockedSkills: deps.lockedSkills } : {}),
    redact: deps.redact,
  });
  const before = deps.mutatorCostUsd?.() ?? 0;
  let op: MutationOp | null = null;
  for (let t = 0; t < MUTATOR_TRIES && op === null; t++) op = await deps.mutator.propose(input);
  evaluator.runCost += (deps.mutatorCostUsd?.() ?? 0) - before;
  return op;
}
