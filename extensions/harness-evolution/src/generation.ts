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
import { type ChildContext, type ChildResult, evaluateChild, type Files, propose } from './child';
import { emptySummary, isTrain } from './climb-support';
import type { ClimbDeps, ClimbOptions, ClimbSummary, EvolutionOptions } from './climb-types';
import { contextHashes } from './context-hash';
import { EligibleView } from './eligible-view';
import { Evaluator } from './evaluator';
import { runHeldoutStep } from './heldout-step';
import { insertRoot, planRoot } from './root';
import { selectParents, smokeSubset } from './selection';
import type { EligibleVariant } from './store';
import type { EvalSuiteRef, EvalSuiteRunReport, StopReason } from './types';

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

/** What differs between the v0 climb and the open-ended run; greedy selection and "a budget stop ends the run" are `!openEnded`. */
interface Mode {
  openEnded: boolean;
  k: number;
  smokeTasks: number;
  reanchorTop: number;
  heldoutPerRun: number;
}

const V0: Mode = { openEnded: false, k: 1, smokeTasks: 0, reanchorTop: 0, heldoutPerRun: 1 };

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
    openEnded: true,
    k: Math.max(1, opts.childrenPerGeneration ?? 2),
    smokeTasks: opts.smokeTasks ?? 5,
    reanchorTop: opts.reanchorTop ?? 3,
    heldoutPerRun: opts.heldoutPerRun ?? 2,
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
  const summary = emptySummary(pid, seed);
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
    const view = new EligibleView(archive, pid, ctx);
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

    const finalise = (): ClimbSummary => {
      const top = view.top(epoch);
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
        view.invalidate();
      }
    }

    const child: ChildContext<TLoop> = {
      deps,
      evaluator,
      view,
      personalityId: pid,
      epoch,
      runId,
      now,
      suite,
      ctx,
      taskIds,
      trainTasks: trainSubset,
      smokeIds,
      smokeSet,
      epochRootFiles,
      hasSkillsDir: live.hasSkillsDir,
      openEnded: mode.openEnded,
      maxCostUsdPerRun: opts.maxCostUsdPerRun,
      maxCostUsdPerGeneration: opts.maxCostUsdPerGeneration,
      aborted,
      reports,
    };

    // --- generations ----------------------------------------------------------
    const patience = opts.patience ?? DEFAULT_PATIENCE;
    let natural: StopReason = 'generations';
    let dry = 0;
    for (let n = 1; n <= opts.generations; n++) {
      if (aborted()) return end('aborted');
      if (evaluator.runCost >= opts.maxCostUsdPerRun) return end('budget');

      const parents = mode.openEnded
        ? selectParents(view.all(), { epoch, k: mode.k, seed, generation: n })
        : [view.top(epoch)].filter((p): p is EligibleVariant => p !== undefined);
      if (parents.length === 0) {
        if (!mode.openEnded) return end('error');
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
        const op = await propose(child, parent, parentFiles);
        const result: ChildResult =
          op === null
            ? { outcome: { childId: null, outcome: 'no_proposal', alpha: null, reason: null } }
            : await evaluateChild(child, { n, parent, parentFiles, op, genStartCost });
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
    const contenders = view
      .all()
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
