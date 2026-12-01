// The search loop (plan 05 Tasks C4, E2-E4). `runClimb` is v0: one parent, greedy, one child per
// generation, no smoke stage, admission rule (a) only. `runEvolution` is v1: DGM parent selection
// (selection.ts), k children per generation, a smoke stage, admission by better / Pareto-novel / new
// cell (admission.ts), re-anchoring when the context changed (D17) and the held-out gate
// (heldout.ts, heldout-step.ts). Both run ONE loop (`runLoop`) over a `Mode`, so a fix to the
// loop is a fix to both. Everything is stored in the full archive schema.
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
//   - a run never submits to the inbox ........... this module imports no inbox port (O1); `submitContender`
//       (promotion.ts) is only reached from `Harness.send`; generation.test.ts "a run submits nothing".
//   - surface check runs BEFORE variant checks ..... `checkVariant` (variant-check.ts), called by
//       `evaluateChild` below; `climb.test.ts` "invalid recorded with surface code, before variant checks run".
//   - one run per personality ....................... `deps.acquireLock` (wiring: `acquireEvolutionLock`);
//       `climb.test.ts` "refuses when the lock is held and releases it after a run".
//   - dedupe by variantId, no second eval ........... `archive.getVariant(childId)`; "dedupe hit skips eval".
//   - budgets ........................................ `maxCostUsdPerRun` / `maxCostUsdPerGeneration`
//       are passed to the suite as `maxCostUsd` and re-checked after each evaluation; "R7 budget stops
//       mid-generation", "per-run budget stops before the next generation"; generation.test.ts
//       "deferred when generation budget runs out".
//   - smoke prunes before the full train run ..... `evaluateChild`; generation.test.ts "smoke stage prunes".
//   - admission reasons ............................ `admit` (admission.ts), stored as `status_reason`.
//   - abort ......................................... `signal.aborted` is checked here (a source maps
//       abort to `stoppedBy: 'error'`); "stops on abort signal".
//   - a refused secret is never persisted ........... a `secret`/`injection_pattern` refusal stores no
//       blob and redacts the op (`redactOp`); "a secret refusal never stores the blob".
//   - held-out text never reaches the mutator ....... the mutator input is built from train data only
//       (`buildMutatorInput` types); "held-out text never reaches the mutator".
//
// LIMITATIONS (not enforced): an op that cannot be applied (`VariantOpError`) is reported through
// `onError` and leaves no row. Re-anchoring happens once, at the start of a run, because the
// context is fixed for the run's life.

import { randomInt, randomUUID } from 'node:crypto';
import { EthosError } from '@ethosagent/types';
import { type AdmissionPeer, admit } from './admission';
import { isTrain, mean, redactOp, renderOutcome, storedReport } from './climb-support';
import type {
  ClimbDeps,
  ClimbOptions,
  ClimbSummary,
  EvolutionOptions,
  GenerationOutcome,
} from './climb-types';
import { contextHashes } from './context-hash';
import { Evaluator } from './evaluator';
import { runHeldoutStep } from './heldout-step';
import { applyOp, VariantOpError, variantIdOf } from './manifest';
import { buildMutatorInput, type RecentOp, type TrainReport } from './mutator-input';
import { insertRoot, planRoot } from './root';
import { selectParents, smokeSubset } from './selection';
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

export type {
  ClimbDeps,
  ClimbOptions,
  ClimbSummary,
  EvolutionOptions,
  GenerationOutcome,
  GenerationOutcomeKind,
  HeldoutResult,
  LivePersonality,
} from './climb-types';

const CONTENDER_MARGIN = 0.05;
const DEFAULT_PATIENCE = 3;
const DEFAULT_HELDOUT_MIN_DELTA = 0.03;
const DEFAULT_HELDOUT_COST_RATIO = 1.25;
const DEFAULT_MAX_HELDOUT_QUERIES = 20;
const MUTATOR_TRIES = 2;
const SMOKE_TOLERANCE = 0.2;

type Files = Record<string, string | null>;
type Outcome = Omit<GenerationOutcome, 'n' | 'parentId' | 'parentAlpha'>;

/** What one proposal came to; `stop` ends the run, `endGeneration` ends only this generation. */
interface ChildResult {
  outcome: Outcome;
  stop?: StopReason;
  endGeneration?: boolean;
}

/** What differs between the v0 climb and the open-ended run. */
interface Mode {
  select: 'greedy' | 'dgm';
  k: number;
  smokeTasks: number;
  openEnded: boolean;
  reanchorTop: number;
  heldoutPerRun: number;
  /** A budget-stopped evaluation ends the run (v0) rather than only the generation. */
  budgetEndsRun: boolean;
}

const V0: Mode = {
  select: 'greedy',
  k: 1,
  smokeTasks: 0,
  openEnded: false,
  reanchorTop: 0,
  heldoutPerRun: 1,
  budgetEndsRun: true,
};

export function runClimb<TLoop = unknown>(
  deps: ClimbDeps<TLoop>,
  opts: ClimbOptions,
): Promise<ClimbSummary> {
  return runLoop(deps, opts, V0);
}

export function runEvolution<TLoop = unknown>(
  deps: ClimbDeps<TLoop>,
  opts: EvolutionOptions,
): Promise<ClimbSummary> {
  return runLoop(deps, opts, {
    select: 'dgm',
    k: Math.max(1, opts.childrenPerGeneration ?? 2),
    smokeTasks: opts.smokeTasks ?? 5,
    openEnded: true,
    reanchorTop: opts.reanchorTop ?? 3,
    heldoutPerRun: opts.heldoutPerRun ?? 2,
    budgetEndsRun: false,
  });
}

async function runLoop<TLoop>(
  deps: ClimbDeps<TLoop>,
  opts: ClimbOptions,
  mode: Mode,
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
  const seed = opts.seed ?? randomInt(2 ** 32);
  const summary: ClimbSummary = {
    runId: '',
    seed,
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
    contenders: [],
    reanchored: [],
  };
  let ev: Evaluator<TLoop> | null = null;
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
    archive.startRun({
      id: runId,
      personalityId: pid,
      epochRootId,
      contextHash: ctx,
      seed,
      configJson: JSON.stringify({ ...opts, signal: undefined }),
      startedAt: now(),
      ...(opts.suite ? { suite: opts.suite } : {}),
    });
    started = true;
    await insertRoot({ archive, blobs, now }, plan, pid, runId);
    const epochRootRow = archive.getVariant(epochRootId);
    const epochRootFiles = epochRootRow
      ? await blobs.load(epochRootRow.manifest)
      : { ...live.files };

    const evaluator = new Evaluator<TLoop>({
      deps,
      archive,
      blobs,
      personalityId: pid,
      personalityDir: live.dir,
      suite,
      trainCtx: ctx,
      heldoutCtx,
      concurrency: deps.concurrency ?? 3,
      ...(opts.signal ? { signal: opts.signal } : {}),
      newId,
      now,
    });
    ev = evaluator;
    const reports = new Map<string, EvalSuiteRunReport>();
    const aborted = (): boolean => opts.signal?.aborted === true;
    const smokeIds =
      mode.smokeTasks > 0 && mode.smokeTasks < taskIds.length
        ? smokeSubset(taskIds, mode.smokeTasks, seed)
        : [];
    const smokeSet = new Set(smokeIds);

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
      summary.costUsd = evaluator.runCost;
      summary.mutatorCostUsd = deps.mutatorCostUsd?.() ?? 0;
      return summary;
    };

    const end = (reason: StopReason): ClimbSummary => {
      const done = finalise();
      done.stopReason = reason;
      return done;
    };
    const stopOf = (r: EvalSuiteRunReport): StopReason =>
      r.stoppedBy === 'budget' ? 'budget' : aborted() ? 'aborted' : 'error';

    // --- ensure live is evaluated on train in this context ---------------------
    const liveFiles: Files = { ...live.files };
    const prior = archive.latestEvaluation(liveId, ctx, 'train');
    if (prior?.stoppedBy !== 'complete' || prior.n !== taskIds.length) {
      if (aborted()) return end('aborted');
      const report = await evaluator.run(
        liveId,
        liveFiles,
        'train',
        taskIds,
        opts.maxCostUsdPerRun,
      );
      reports.set(liveId, report);
      const row = evaluator.record(liveId, report, 'train', 'full');
      if (report.stoppedBy !== 'complete') return end(stopOf(report));
      summary.rootAlpha = row.meanScore;
    } else {
      summary.rootAlpha = prior.meanScore;
    }
    summary.bestAlpha = summary.rootAlpha;

    // --- re-anchor (D17): the top admitted variants of an older context, scored in today's ---
    if (mode.reanchorTop > 0) {
      const alphas = archive.latestAlphas(pid);
      const stale = archive
        .variants(pid, { epoch, status: ['admitted'] })
        .filter((v) => alphas.has(v.id) && archive.latestAlpha(v.id, ctx) === null)
        .sort((a, b) => (alphas.get(b.id) ?? 0) - (alphas.get(a.id) ?? 0))
        .slice(0, mode.reanchorTop);
      for (const v of stale) {
        if (aborted()) return end('aborted');
        if (evaluator.runCost >= opts.maxCostUsdPerRun) return end('budget');
        const files = await blobs.load(v.manifest);
        const report = await evaluator.run(
          v.id,
          files,
          'train',
          taskIds,
          opts.maxCostUsdPerRun - evaluator.runCost,
        );
        evaluator.record(v.id, report, 'train', 'reanchor');
        if (report.stoppedBy !== 'complete') return end(stopOf(report));
        reports.set(v.id, report);
        summary.reanchored.push(v.id);
      }
    }

    const scoresOf = (id: string): ReadonlyMap<string, number> =>
      new Map(
        (archive.latestEvaluation(id, ctx, 'train')?.scores ?? []).map((s) => [s.taskId, s.score]),
      );

    /** The parent's score on the smoke subset (its full alpha when none of those tasks were stored). */
    const parentSmokeAlpha = (parent: EligibleVariant): number => {
      const xs = [...scoresOf(parent.id)].filter(([t]) => smokeSet.has(t)).map(([, s]) => s);
      return xs.length > 0 ? mean(xs) : parent.alpha;
    };

    /**
     * Apply `op` to the parent, run the checks and the staged evaluation; archive the child and say
     * what came of it. `stop` is set when the run must end, `endGeneration` when only this
     * generation's budget is spent.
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

      const allowance = (): number =>
        Math.min(
          opts.maxCostUsdPerRun - evaluator.runCost,
          opts.maxCostUsdPerGeneration - (evaluator.runCost - g.genStartCost),
        );
      /** An evaluation that did not complete: the child is kept as `deferred`. */
      const defer = (reports: Array<[EvalSuiteRunReport, 'smoke' | 'full']>): ChildResult => {
        const last = reports[reports.length - 1]?.[0];
        const why = last?.stoppedBy === 'error' ? 'eval_error' : 'budget';
        archive.insertVariant({ ...base, op, status: 'deferred', statusReason: why });
        for (const [r, stage] of reports) evaluator.record(childId, r, 'train', stage);
        const runOver = evaluator.runCost >= opts.maxCostUsdPerRun;
        const stop: StopReason | undefined =
          why === 'eval_error'
            ? aborted()
              ? 'aborted'
              : 'error'
            : mode.budgetEndsRun || runOver
              ? 'budget'
              : undefined;
        return {
          outcome: { childId, outcome: 'deferred', alpha: null, reason: why },
          ...(stop ? { stop } : { endGeneration: true }),
        };
      };

      // A child proposed after its generation's budget is gone is archived, not evaluated.
      if (!mode.budgetEndsRun && allowance() <= 0) return defer([]);

      const staged: Array<[EvalSuiteRunReport, 'smoke' | 'full']> = [];
      if (smokeIds.length > 0) {
        const smoke = await evaluator.run(childId, childFiles, 'train', smokeIds, allowance());
        staged.push([smoke, 'smoke']);
        if (smoke.stoppedBy !== 'complete') return defer(staged);
        if (mean(smoke.scores.map((s) => s.score)) < parentSmokeAlpha(parent) - SMOKE_TOLERANCE) {
          archive.insertVariant({ ...base, op, status: 'rejected', statusReason: 'smoke' });
          evaluator.record(childId, smoke, 'train', 'smoke');
          return { outcome: { childId, outcome: 'rejected', alpha: null, reason: 'smoke' } };
        }
      }

      const full = await evaluator.run(childId, childFiles, 'train', taskIds, allowance());
      staged.push([full, 'full']);
      if (full.stoppedBy !== 'complete') return defer(staged);
      reports.set(childId, full);
      const alpha = mean(full.scores.map((s) => s.score));
      const peers: AdmissionPeer[] = mode.openEnded
        ? archive.eligible(pid, ctx).map((e) => ({
            alpha: e.alpha,
            scores: scoresOf(e.id),
            toolBucket: e.toolBucket,
            promptBucket: e.promptBucket,
          }))
        : [];
      const reason = admit({
        childAlpha: alpha,
        parentAlpha: parent.alpha,
        trainTasks: taskIds.length,
        childScores: new Map(full.scores.map((s) => [s.taskId, s.score])),
        childCell: { toolBucket: base.toolBucket ?? 0, promptBucket: base.promptBucket ?? 0 },
        peers,
        openEnded: mode.openEnded,
      });
      archive.insertVariant({
        ...base,
        op,
        status: reason ? 'admitted' : 'rejected',
        statusReason: reason ?? 'no_gain',
      });
      for (const [r, stage] of staged) evaluator.record(childId, r, 'train', stage);
      return {
        outcome: {
          childId,
          outcome: reason ? 'admitted' : 'rejected',
          alpha,
          reason: reason ?? 'no_gain',
        },
      };
    };

    /** Ask the mutator (≤ MUTATOR_TRIES) for one op on `parent`, counting its spend. */
    const propose = async (
      parent: EligibleVariant,
      parentFiles: Files,
    ): Promise<MutationOp | null> => {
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
      const before = deps.mutatorCostUsd?.() ?? 0;
      let op: MutationOp | null = null;
      for (let t = 0; t < MUTATOR_TRIES && op === null; t++) op = await deps.mutator.propose(input);
      evaluator.runCost += (deps.mutatorCostUsd?.() ?? 0) - before;
      return op;
    };

    // --- generations ----------------------------------------------------------
    const patience = opts.patience ?? DEFAULT_PATIENCE;
    let natural: StopReason = 'generations';
    let dry = 0;
    for (let n = 1; n <= opts.generations; n++) {
      if (aborted()) return end('aborted');
      if (evaluator.runCost >= opts.maxCostUsdPerRun) return end('budget');

      const parents =
        mode.select === 'greedy'
          ? [topEligible()].filter((p): p is EligibleVariant => p !== undefined)
          : selectParents(archive.eligible(pid, ctx), { epoch, k: mode.k, seed, generation: n });
      if (parents.length === 0) {
        if (mode.select === 'greedy') return end('error');
        break; // every variant already scores 1: nothing left to improve
      }

      archive.startGeneration({ runId, n, parentIds: parents.map((p) => p.id), startedAt: now() });
      const genStartCost = evaluator.runCost;
      const mutatorBefore = deps.mutatorCostUsd?.() ?? 0;
      let children = 0;
      let admitted = 0;
      let stop: StopReason | undefined;

      for (const [i, parent] of parents.entries()) {
        if (evaluator.runCost >= opts.maxCostUsdPerRun) {
          stop = 'budget';
          break;
        }
        if (i > 0 && evaluator.runCost - genStartCost >= opts.maxCostUsdPerGeneration) break;

        const parentFiles = await blobs.load(parent.manifest);
        const op = await propose(parent, parentFiles);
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
        // A child counts when it reached the archive: not a missing proposal, an inapplicable op or a dedupe hit.
        if (kind !== 'no_proposal' && kind !== 'op_error' && kind !== 'dedupe') children++;
        if (kind === 'admitted') admitted++;
        if (result.stop) {
          stop = result.stop;
          break;
        }
        if (result.endGeneration) break;
      }

      archive.endGeneration(runId, n, {
        children,
        admitted,
        costUsd: evaluator.runCost - genStartCost,
        mutatorCostUsd: (deps.mutatorCostUsd?.() ?? 0) - mutatorBefore,
        endedAt: now(),
      });
      if (stop) return end(stop);
      dry = admitted > 0 ? 0 : dry + 1;
      if (dry >= patience) {
        natural = 'patience';
        break;
      }
    }

    // --- held-out (D12): the best admitted contenders against live ---------------
    const contenders = archive
      .eligible(pid, ctx)
      .filter(
        (v) =>
          v.epoch === epoch &&
          v.runId === runId &&
          v.status === 'admitted' &&
          v.id !== liveId &&
          v.alpha >= summary.rootAlpha + CONTENDER_MARGIN - 1e-12,
      )
      .sort((a, b) => b.alpha - a.alpha);
    summary.contenders = await runHeldoutStep({
      archive,
      blobs,
      ev: evaluator,
      personalityId: pid,
      suiteVersion: suite.version,
      heldoutCtx,
      liveId,
      liveFiles,
      contenders,
      gate: {
        minDelta: opts.heldoutMinDelta ?? DEFAULT_HELDOUT_MIN_DELTA,
        minVerifiedShare: opts.heldoutMinVerifiedShare ?? 0,
        maxCostRatio: opts.heldoutMaxCostRatio ?? DEFAULT_HELDOUT_COST_RATIO,
      },
      perRun: mode.heldoutPerRun,
      maxPerVersion: opts.maxHeldoutQueriesPerVersion ?? DEFAULT_MAX_HELDOUT_QUERIES,
      maxCostUsdPerRun: opts.maxCostUsdPerRun,
      aborted,
      newId,
      now,
    });
    summary.heldout = summary.contenders[0] ?? null;
    summary.stopReason = aborted() ? 'aborted' : natural;
    return finalise();
  } finally {
    if (started) archive.endRun(summary.runId, summary.stopReason, ev?.runCost ?? 0);
    await lock.release();
  }
}
