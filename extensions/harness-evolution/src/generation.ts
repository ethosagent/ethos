// `runClimb`: the v0 search loop (plan 05 Task C4): one parent, greedy, one personality, one child
// per generation, no smoke stage, admission rule (a) only (D10). Everything is stored in the full
// archive schema, so the v1 loop (E2-E4) builds on the same rows.
//
// The engine sees only injected ports: `Mutator`, `EvalSuitePort`, `VariantChecks`, `VariantBlobs`
// (a `ContentStore`), `SQLiteEvolutionArchive`, `readLive` (read-only), `acquireLock`, `onError`.
//
// Enforcers, by guarantee (rule 12):
//   - the engine writes no live personality file ... it holds no `Storage` and no writer. The
//       `Storage` the wiring gives `JsonlSplitSource` is read-only in practice (task files);
//       pinned structurally by `__tests__/no-live-writes.test.ts`, by the "live files are not
//       mutated" case in `__tests__/climb.test.ts`, and end to end by the guarded-Storage case
//       in apps/ethos/src/commands/__tests__/harness.test.ts.
//   - surface check runs BEFORE variant checks ..... `checkVariant` (variant-check.ts), called by
//       `evaluateChild` below; `climb.test.ts` "invalid recorded with surface code, before variant checks run".
//   - one run per personality ....................... `deps.acquireLock` (wiring: `acquireEvolutionLock`);
//       `climb.test.ts` "refuses when the lock is held and releases it after a run".
//   - dedupe by variantId, no second eval ........... `archive.getVariant(childId)`; "dedupe hit skips eval".
//   - budgets ........................................ `maxCostUsdPerRun` / `maxCostUsdPerGeneration`
//       are passed to the suite as `maxCostUsd` and re-checked after each evaluation; "R7 budget stops
//       mid-generation", "per-run budget stops before the next generation".
//   - abort ......................................... `signal.aborted` is checked here (a source maps
//       abort to `stoppedBy: 'error'`); "stops on abort signal".
//   - a refused secret is never persisted ........... a `secret`/`injection_pattern` refusal stores no
//       blob and redacts the op (`redactOp`); "a secret refusal never stores the blob".
//   - held-out text never reaches the mutator ....... the mutator input is built from train data only
//       (`buildMutatorInput` types); "held-out text never reaches the mutator".
//
// LIMITATIONS (not enforced): the v0 held-out verdict is the delta clause of D12 only (minDelta);
// the full `wins` (flags, verified share, cost ratio, regressions) arrives with heldout.ts (E4).
// An op that cannot be applied (`VariantOpError`) is reported through `onError` and leaves no row.
// Reanchoring when the context changes mid-archive is v1 (a new context re-evaluates the root only).

import { randomUUID } from 'node:crypto';
import { EthosError } from '@ethosagent/types';
import { isTrain, mean, redactOp, renderOutcome, storedReport } from './climb-support';
import type {
  ClimbDeps,
  ClimbOptions,
  ClimbSummary,
  GenerationOutcome,
  HeldoutResult,
} from './climb-types';
import { contextHashes } from './context-hash';
import { applyOp, VariantOpError, variantIdOf } from './manifest';
import { buildMutatorInput, type RecentOp, type TrainReport } from './mutator-input';
import { insertRoot, planRoot } from './root';
import type { EligibleVariant } from './store';
import { descriptorOf } from './surface';
import type {
  EvalSplit,
  EvalSuiteRef,
  EvalSuiteRunReport,
  EvaluationRow,
  MutationOp,
  StopReason,
  TaskScoreRow,
  VariantManifest,
  VariantRow,
} from './types';
import { checkVariant } from './variant-check';

export type {
  ClimbDeps,
  ClimbOptions,
  ClimbSummary,
  GenerationOutcome,
  GenerationOutcomeKind,
  HeldoutResult,
  LivePersonality,
} from './climb-types';

const MIN_DELTA = 0.02;
const CONTENDER_MARGIN = 0.05;
const DEFAULT_PATIENCE = 3;
const DEFAULT_HELDOUT_MIN_DELTA = 0.03;
const DEFAULT_MAX_HELDOUT_QUERIES = 20;
const MIN_HELDOUT_N = 10;
const MUTATOR_TRIES = 2;

type Files = Record<string, string | null>;

type Outcome = Omit<GenerationOutcome, 'n' | 'parentId' | 'parentAlpha'>;

/** What one generation's proposal came to; `stop` ends the run after this generation is closed. */
interface ChildResult {
  outcome: Outcome;
  stop?: StopReason;
}

export async function runClimb<TLoop = unknown>(
  deps: ClimbDeps<TLoop>,
  opts: ClimbOptions,
): Promise<ClimbSummary> {
  const { archive, blobs } = deps;
  const now = deps.now ?? (() => new Date().toISOString());
  const newId = deps.newId ?? randomUUID;
  const pid = opts.personalityId;

  const lock = deps.acquireLock ? await deps.acquireLock(pid) : { release: async () => {} };
  if (lock === null) {
    throw new EthosError({
      code: 'JOB_LOCK_FAILED',
      cause: `Another harness run holds the evolution lock for "${pid}".`,
      action: 'Wait for it to finish, or check `ethos harness status`.',
    });
  }

  // The single source of the stop reason: `archive.endRun` reads `summary.stopReason` in `finally`.
  // It stays 'error' until a path below sets it, so a throw anywhere is recorded as an error
  // (`climb.test.ts` "records an error stop and releases the lock").
  const summary: ClimbSummary = {
    runId: '',
    personalityId: pid,
    epoch: 0,
    rootId: '',
    contextHash: '',
    suiteVersion: '',
    trainTasks: 0,
    rootAlpha: 0,
    bestId: '',
    bestAlpha: 0,
    generations: [],
    stopReason: 'error',
    costUsd: 0,
    mutatorCostUsd: 0,
    heldout: null,
  };
  let runCost = 0;
  let started = false;
  try {
    const resolved = await deps.suite.resolve(pid);
    if (resolved === null) {
      throw new EthosError({
        code: 'CONFIG_MISSING',
        cause: `No eval suite found for "${pid}".`,
        action: 'Pass --tasks and --expected pointing at JSONL eval files.',
      });
    }
    const suite: EvalSuiteRef = resolved;
    const trainRefs = (await deps.suite.tasks(suite, 'train')).filter(isTrain);
    const trainTasks = trainRefs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const trainSubset = trainTasks.slice(0, opts.maxTrainTasks);
    const taskIds = trainSubset.map((t) => t.id);
    if (taskIds.length === 0) {
      throw new EthosError({
        code: 'CONFIG_MISSING',
        cause: `The eval suite for "${pid}" has no train tasks.`,
        action: 'Add at least two tasks: one is held out, the rest train.',
      });
    }
    const { train: ctx, heldout: heldoutCtx } = contextHashes(suite.version, deps.context);

    // --- root (D16) ---------------------------------------------------------
    const plan = await planRoot(deps, pid);
    const { live, liveId, epoch, epochRootId } = plan;

    const runId = newId();
    const seed = opts.seed ?? 0;
    archive.startRun({
      id: runId,
      personalityId: pid,
      epochRootId,
      contextHash: ctx,
      seed,
      configJson: JSON.stringify({ ...opts, signal: undefined }),
      startedAt: now(),
    });
    started = true;
    await insertRoot({ archive, blobs, now }, plan, pid, runId);
    const epochRootRow = archive.getVariant(epochRootId);
    const epochRootFiles = epochRootRow
      ? await blobs.load(epochRootRow.manifest)
      : { ...live.files };

    const reports = new Map<string, EvalSuiteRunReport>();
    const concurrency = deps.concurrency ?? 3;
    const aborted = (): boolean => opts.signal?.aborted === true;

    const evaluate = async (
      variantId: string,
      files: Files,
      split: EvalSplit,
      ids: readonly string[] | undefined,
      maxCostUsd: number,
    ): Promise<EvalSuiteRunReport> => {
      const variant = await blobs.materialize({
        variantId,
        personalityId: pid,
        personalityDir: live.dir,
        files,
      });
      const report = await deps.suite.run({
        suite,
        split,
        ...(ids ? { taskIds: ids } : {}),
        loopFactory: deps.loopFactory,
        variant,
        maxCostUsd: Math.max(0, maxCostUsd),
        concurrency,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      runCost += report.totalCostUsd;
      return report;
    };

    const record = (
      variantId: string,
      report: EvalSuiteRunReport,
      split: EvalSplit,
      stage: EvaluationRow['stage'],
    ): EvaluationRow => {
      const n = report.scores.length;
      const row: EvaluationRow = {
        id: newId(),
        variantId,
        contextHash: split === 'train' ? ctx : heldoutCtx,
        split,
        stage,
        suiteVersion: suite.version,
        n,
        meanScore: mean(report.scores.map((s) => s.score)),
        passes: report.scores.filter((s) => s.passed).length,
        verifiedShare: n === 0 ? 0 : report.scores.filter((s) => s.verified).length / n,
        costUsd: report.totalCostUsd,
        stoppedBy: report.stoppedBy,
        createdAt: now(),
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
      archive.recordEvaluation(row, scores);
      return row;
    };

    Object.assign(summary, {
      runId,
      epoch,
      rootId: liveId,
      contextHash: ctx,
      suiteVersion: suite.version,
      trainTasks: taskIds.length,
      bestId: liveId,
    });

    /** The best eligible variant of this epoch in today's context; the earliest wins a tie. */
    const topEligible = (): EligibleVariant | undefined => {
      let top: EligibleVariant | undefined;
      for (const v of archive.eligible(pid, ctx)) {
        if (v.epoch !== epoch) continue;
        if (top === undefined || v.alpha > top.alpha) top = v;
      }
      return top;
    };

    const finalise = (): ClimbSummary => {
      const top = topEligible();
      summary.bestId = top?.id ?? liveId;
      summary.bestAlpha = top?.alpha ?? summary.rootAlpha;
      summary.costUsd = runCost;
      summary.mutatorCostUsd = deps.mutatorCostUsd?.() ?? 0;
      return summary;
    };

    const end = (reason: StopReason): ClimbSummary => {
      const done = finalise();
      done.stopReason = reason;
      return done;
    };

    // --- ensure the root is evaluated on train in this context ----------------
    const liveFiles: Files = { ...live.files };
    const prior = archive.latestEvaluation(liveId, ctx, 'train');
    if (prior?.stoppedBy !== 'complete' || prior.n !== taskIds.length) {
      if (aborted()) {
        return end('aborted');
      }
      const report = await evaluate(liveId, liveFiles, 'train', taskIds, opts.maxCostUsdPerRun);
      reports.set(liveId, report);
      const row = record(liveId, report, 'train', 'full');
      if (report.stoppedBy !== 'complete') {
        return end(report.stoppedBy === 'budget' ? 'budget' : aborted() ? 'aborted' : 'error');
      }
      summary.rootAlpha = row.meanScore;
    } else {
      summary.rootAlpha = prior.meanScore;
    }
    summary.bestAlpha = summary.rootAlpha;

    /**
     * Apply `op` to the parent, run the checks and, if it passes, the train evaluation; archive
     * the child and say what came of it. `stop` is set when the evaluation did not complete.
     */
    const evaluateChild = async (g: {
      n: number;
      parent: EligibleVariant;
      parentFiles: Files;
      op: MutationOp;
      genStartCost: number;
    }): Promise<ChildResult> => {
      const { n, parent, parentFiles, op } = g;
      let childFiles: Files;
      try {
        childFiles = applyOp(parentFiles, op);
      } catch (err) {
        if (!(err instanceof VariantOpError)) throw err;
        deps.onError?.(err);
        return {
          outcome: { childId: null, outcome: 'op_error', alpha: null, reason: err.message },
        };
      }

      const childHashes = blobs.hashesOf(childFiles);
      const manifest: VariantManifest = { personalityId: pid, files: childHashes };
      const childId = variantIdOf(manifest);
      if (archive.getVariant(childId)) {
        return {
          outcome: { childId, outcome: 'dedupe', alpha: null, reason: 'already archived' },
        };
      }

      const base: Omit<VariantRow, 'status' | 'statusReason' | 'op'> = {
        id: childId,
        personalityId: pid,
        parentId: parent.id,
        epoch,
        origin: 'mutation',
        manifest: childHashes,
        ...descriptorOf(childFiles),
        runId,
        generation: n,
        promotionState: 'none',
        candidateId: null,
        createdAt: now(),
      };

      const checked = await checkVariant({
        epochRoot: epochRootFiles,
        child: childFiles,
        hasSkillsDir: live.hasSkillsDir,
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

      const genSpent = runCost - g.genStartCost;
      const allowance = Math.min(
        opts.maxCostUsdPerRun - runCost,
        opts.maxCostUsdPerGeneration - genSpent,
      );
      const report = await evaluate(childId, childFiles, 'train', taskIds, allowance);
      if (report.stoppedBy !== 'complete') {
        const why = report.stoppedBy === 'budget' ? 'budget' : 'eval_error';
        archive.insertVariant({ ...base, op, status: 'deferred', statusReason: why });
        record(childId, report, 'train', 'full');
        return {
          outcome: { childId, outcome: 'deferred', alpha: null, reason: why },
          stop: why === 'budget' ? 'budget' : aborted() ? 'aborted' : 'error',
        };
      }
      reports.set(childId, report);
      const alpha = mean(report.scores.map((s) => s.score));
      const delta = Math.max(MIN_DELTA, 1 / taskIds.length);
      const better = alpha >= parent.alpha + delta;
      archive.insertVariant({
        ...base,
        op,
        status: better ? 'admitted' : 'rejected',
        statusReason: better ? null : 'no_gain',
      });
      record(childId, report, 'train', 'full');
      return {
        outcome: {
          childId,
          outcome: better ? 'admitted' : 'rejected',
          alpha,
          reason: better ? null : 'no_gain',
        },
      };
    };

    // --- generations ----------------------------------------------------------
    const patience = opts.patience ?? DEFAULT_PATIENCE;
    let dry = 0;
    for (let n = 1; n <= opts.generations; n++) {
      if (aborted()) return end('aborted');
      if (runCost >= opts.maxCostUsdPerRun) return end('budget');

      const parent = topEligible();
      if (!parent) return end('error');

      archive.startGeneration({ runId, n, parentIds: [parent.id], startedAt: now() });
      const genStartCost = runCost;
      const mutatorBefore = deps.mutatorCostUsd?.() ?? 0;

      const parentFiles = await blobs.load(parent.manifest);
      const stored = reports.get(parent.id);
      const trainReport: TrainReport = stored
        ? { ...stored, split: 'train' }
        : storedReport(archive, parent.id, ctx, suite);
      const recent: RecentOp[] = archive.recentOps(parent.id, 5).map((r) => ({
        op: r.op,
        outcome: renderOutcome(r),
      }));
      const input = buildMutatorInput({
        variantId: parent.id,
        files: parentFiles,
        epochRootFiles,
        trainReport,
        trainTasks: trainSubset,
        recentOps: recent,
        ...(deps.lockedSkills ? { lockedSkills: deps.lockedSkills } : {}),
        redact: deps.redact,
      });

      let op: MutationOp | null = null;
      for (let t = 0; t < MUTATOR_TRIES && op === null; t++) op = await deps.mutator.propose(input);
      runCost += (deps.mutatorCostUsd?.() ?? 0) - mutatorBefore;

      const result: ChildResult =
        op === null
          ? { outcome: { childId: null, outcome: 'no_proposal', alpha: null, reason: null } }
          : await evaluateChild({ n, parent, parentFiles, op, genStartCost });
      const kind = result.outcome.outcome;
      summary.generations.push({
        n,
        parentId: parent.id,
        parentAlpha: parent.alpha,
        ...result.outcome,
      });

      // One child counts when it reached the archive: not a missing proposal, an inapplicable op or a dedupe hit.
      const children = kind === 'no_proposal' || kind === 'op_error' || kind === 'dedupe' ? 0 : 1;
      const admitted = kind === 'admitted' ? 1 : 0;
      archive.endGeneration(runId, n, {
        children,
        admitted,
        costUsd: runCost - genStartCost,
        mutatorCostUsd: (deps.mutatorCostUsd?.() ?? 0) - mutatorBefore,
        endedAt: now(),
      });
      if (result.stop) return end(result.stop);
      dry = admitted > 0 ? 0 : dry + 1;
      if (dry >= patience) return end('patience');
    }

    // --- held-out, once, for the best admitted variant ------------------------
    await heldoutStep();
    summary.stopReason = 'generations';
    return finalise();

    async function heldoutStep(): Promise<void> {
      const top = topEligible();
      if (!top || top.id === liveId) return;
      if (top.alpha < summary.rootAlpha + CONTENDER_MARGIN) return;
      const cap = opts.maxHeldoutQueriesPerVersion ?? DEFAULT_MAX_HELDOUT_QUERIES;
      if (archive.quotaUsed(pid, suite.version) >= cap) return;
      if (aborted() || runCost >= opts.maxCostUsdPerRun) return;

      const minDelta = opts.heldoutMinDelta ?? DEFAULT_HELDOUT_MIN_DELTA;
      const verdictOf = (cand: EvaluationRow, lv: EvaluationRow): HeldoutResult => {
        const reasons: string[] = [];
        if (cand.n === 0) reasons.push('no held-out tasks ran');
        else if (cand.n < MIN_HELDOUT_N) reasons.push(`n ${cand.n} < ${MIN_HELDOUT_N}`);
        if (cand.meanScore - lv.meanScore < minDelta) {
          reasons.push(
            `delta ${(cand.meanScore - lv.meanScore).toFixed(3)} < minDelta ${minDelta}`,
          );
        }
        return {
          variantId: top.id,
          liveVariantId: liveId,
          wins: reasons.length === 0,
          reasons,
          candidateMean: cand.meanScore,
          liveMean: lv.meanScore,
          n: cand.n,
        };
      };
      const complete = <T extends EvaluationRow>(r: T | null): T | null =>
        r && r.stoppedBy === 'complete' ? r : null;

      // A held-out result for this contender already exists: reuse it, spend no quota (D12).
      const known = complete(archive.latestEvaluation(top.id, heldoutCtx, 'heldout'));
      const knownLive = complete(archive.latestEvaluation(liveId, heldoutCtx, 'heldout'));
      if (known && knownLive) {
        summary.heldout = verdictOf(known, knownLive);
        return;
      }

      const heldout = async (variantId: string, files: Files) => {
        const report = await evaluate(
          variantId,
          files,
          'heldout',
          undefined,
          opts.maxCostUsdPerRun - runCost,
        );
        return {
          complete: report.stoppedBy === 'complete',
          row: record(variantId, report, 'heldout', 'heldout'),
        };
      };

      // D12: each held-out evaluation writes one query row, recorded as soon as the contender's
      // evaluation returns, so quota cannot be spent unrecorded.
      const cand = await heldout(top.id, await blobs.load(top.manifest));
      let liveRow: EvaluationRow | null = knownLive;
      let finished = cand.complete;
      if (finished && !liveRow) {
        const lv = await heldout(liveId, liveFiles);
        finished = lv.complete;
        liveRow = lv.row;
      }
      const result = finished && liveRow ? verdictOf(cand.row, liveRow) : null;
      archive.recordHeldoutQuery({
        id: newId(),
        personalityId: pid,
        suiteVersion: suite.version,
        variantId: top.id,
        liveVariantId: liveId,
        evaluationId: cand.row.id,
        wins: result?.wins ?? false,
        reasons: result?.reasons ?? ['incomplete'],
        createdAt: now(),
      });
      summary.heldout = result;
    }
  } finally {
    if (started) archive.endRun(summary.runId, summary.stopReason, runCost);
    await lock.release();
  }
}
