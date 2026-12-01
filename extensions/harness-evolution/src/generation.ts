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
//   - surface check runs BEFORE variant checks ..... `evaluateChild` below; `climb.test.ts`
//       "invalid recorded with surface code, before variant checks run".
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
import type { VariantBlobs } from './blobs';
import { type ContextParts, contextHash } from './context-hash';
import { applyOp, VariantOpError, variantIdOf } from './manifest';
import {
  buildMutatorInput,
  type Mutator,
  type RecentOp,
  type TrainReport,
  type TrainTask,
} from './mutator-input';
import { insertRoot, planRoot } from './root';
import type { SQLiteEvolutionArchive } from './store';
import { checkVariantSurface, descriptorOf, type SurfaceInput } from './surface';
import type {
  EvalSplit,
  EvalSuitePort,
  EvalSuiteRef,
  EvalSuiteRunReport,
  EvalTaskRef,
  EvaluationRow,
  MutationOp,
  StopReason,
  TaskScoreRow,
  VariantChecks,
  VariantLoopFactory,
  VariantManifest,
  VariantRow,
  VariantStatus,
} from './types';

export interface LivePersonality {
  /** Absolute live dir. Read-only: nothing here is ever written. */
  dir: string;
  /** relPath → text, null = absent. Mutable-surface paths only. */
  files: Readonly<Record<string, string | null>>;
  hasSkillsDir: boolean;
}

export interface ClimbDeps<TLoop = unknown> {
  archive: SQLiteEvolutionArchive;
  blobs: VariantBlobs;
  suite: EvalSuitePort<TLoop>;
  loopFactory: VariantLoopFactory<TLoop>;
  mutator: Mutator;
  checks: VariantChecks;
  textChecks: SurfaceInput['textChecks'];
  /** The repo's secret redactor; applied to task text shown to the mutator. */
  redact: (text: string) => string;
  readLive(personalityId: string): Promise<LivePersonality>;
  context: ContextParts;
  /** `null` = another run holds the personality's lock. */
  acquireLock?: (personalityId: string) => Promise<{ release(): Promise<void> } | null>;
  /** Skill paths the skill lock forbids touching. */
  lockedSkills?: ReadonlySet<string>;
  /** Cumulative mutator spend in USD, read before and after each proposal. */
  mutatorCostUsd?: () => number;
  concurrency?: number;
  now?: () => string;
  newId?: () => string;
  onError?: (err: unknown) => void;
}

export interface ClimbOptions {
  personalityId: string;
  generations: number;
  maxCostUsdPerRun: number;
  maxCostUsdPerGeneration: number;
  maxTrainTasks: number;
  patience?: number;
  seed?: number;
  /** Held-out clause: minimum mean delta over live. Default 0.03. */
  heldoutMinDelta?: number;
  maxHeldoutQueriesPerVersion?: number;
  signal?: AbortSignal;
}

export type GenerationOutcomeKind =
  | 'admitted'
  | 'rejected'
  | 'invalid'
  | 'deferred'
  | 'dedupe'
  | 'no_proposal'
  | 'op_error';

export interface GenerationOutcome {
  n: number;
  parentId: string;
  childId: string | null;
  outcome: GenerationOutcomeKind;
  alpha: number | null;
  parentAlpha: number;
  reason: string | null;
}

export interface HeldoutResult {
  variantId: string;
  liveVariantId: string;
  wins: boolean;
  reasons: string[];
  candidateMean: number;
  liveMean: number;
  n: number;
}

export interface ClimbSummary {
  runId: string;
  personalityId: string;
  epoch: number;
  rootId: string;
  contextHash: string;
  suiteVersion: string;
  trainTasks: number;
  rootAlpha: number;
  bestId: string;
  bestAlpha: number;
  generations: GenerationOutcome[];
  stopReason: StopReason;
  costUsd: number;
  mutatorCostUsd: number;
  heldout: HeldoutResult | null;
}

const MIN_DELTA = 0.02;
const CONTENDER_MARGIN = 0.05;
const DEFAULT_PATIENCE = 3;
const DEFAULT_HELDOUT_MIN_DELTA = 0.03;
const DEFAULT_MAX_HELDOUT_QUERIES = 20;
const MIN_HELDOUT_N = 10;
const MUTATOR_TRIES = 2;

type Files = Record<string, string | null>;

function mean(xs: readonly number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function isTrain(t: EvalTaskRef): t is TrainTask {
  return t.split === 'train';
}

function redactOp(op: MutationOp, redact: (s: string) => string): MutationOp {
  const rationale = redact(op.rationale);
  switch (op.kind) {
    case 'expression.rewrite':
      return { ...op, text: redact(op.text), rationale };
    case 'skill.rewrite':
    case 'skill.create':
      return { ...op, content: redact(op.content), rationale };
    case 'config.set':
      return { ...op, value: redact(op.value), rationale };
    case 'toolset.remove':
    case 'toolset.restore':
    case 'skill.remove':
      return { ...op, rationale };
    default:
      return assertNever(op);
  }
}

function assertNever(op: never): never {
  throw new Error(`unknown mutation op: ${JSON.stringify(op)}`);
}

function renderOutcome(r: {
  status: VariantStatus;
  reason: string | null;
  delta: number | null;
}): string {
  if (r.status === 'admitted' && r.delta !== null) {
    return `admitted (${r.delta >= 0 ? '+' : ''}${r.delta.toFixed(2)})`;
  }
  return r.reason ? `${r.status} (${r.reason})` : r.status;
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

  let stop: StopReason = 'error';
  let runCost = 0;
  let runId = '';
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
    const taskIds = trainTasks.slice(0, opts.maxTrainTasks).map((t) => t.id);
    if (taskIds.length === 0) {
      throw new EthosError({
        code: 'CONFIG_MISSING',
        cause: `The eval suite for "${pid}" has no train tasks.`,
        action: 'Add at least two tasks: one is held out, the rest train.',
      });
    }
    const idSet = new Set(taskIds);
    const trainSubset = trainTasks.filter((t) => idSet.has(t.id));
    const ctx = contextHash(suite, 'train', deps.context);
    const heldoutCtx = contextHash(suite, 'heldout', deps.context);

    // --- root (D16) ---------------------------------------------------------
    const plan = await planRoot(deps, pid);
    const { live, liveId, epoch, epochRootId } = plan;

    runId = newId();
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

    const summary: ClimbSummary = {
      runId,
      personalityId: pid,
      epoch,
      rootId: liveId,
      contextHash: ctx,
      suiteVersion: suite.version,
      trainTasks: taskIds.length,
      rootAlpha: 0,
      bestId: liveId,
      bestAlpha: 0,
      generations: [],
      stopReason: 'generations',
      costUsd: 0,
      mutatorCostUsd: 0,
      heldout: null,
    };
    const finish = (reason: StopReason): void => {
      stop = reason;
      summary.stopReason = reason;
    };

    const end = (reason: StopReason): ClimbSummary => {
      finish(reason);
      return finalise(summary);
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

    // --- generations ----------------------------------------------------------
    const patience = opts.patience ?? DEFAULT_PATIENCE;
    let dry = 0;
    let n = 0;
    finish('generations');
    for (n = 1; n <= opts.generations; n++) {
      if (aborted()) return end('aborted');
      if (runCost >= opts.maxCostUsdPerRun) return end('budget');

      const eligible = archive.eligible(pid, ctx).filter((v) => v.epoch === epoch);
      let parent = eligible[0];
      for (const v of eligible) if (parent && v.alpha > parent.alpha) parent = v;
      if (!parent) return end('error');

      archive.startGeneration({ runId, n, parentIds: [parent.id], startedAt: now() });
      const genStartCost = runCost;
      const mutatorBefore = deps.mutatorCostUsd?.() ?? 0;
      let admitted = 0;
      let childCount = 0;

      const out = (o: Omit<GenerationOutcome, 'n' | 'parentId' | 'parentAlpha'>): void => {
        summary.generations.push({ n, parentId: parent.id, parentAlpha: parent.alpha, ...o });
      };
      const closeGeneration = (): void => {
        const mutatorCost = (deps.mutatorCostUsd?.() ?? 0) - mutatorBefore;
        archive.endGeneration(runId, n, {
          children: childCount,
          admitted,
          costUsd: runCost - genStartCost,
          mutatorCostUsd: mutatorCost,
          endedAt: now(),
        });
      };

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

      const settle = (): void => {
        dry = admitted > 0 ? 0 : dry + 1;
        closeGeneration();
      };

      if (op === null) {
        out({ childId: null, outcome: 'no_proposal', alpha: null, reason: null });
        settle();
        if (dry >= patience) return end('patience');
        continue;
      }

      let childFiles: Files;
      try {
        childFiles = applyOp(parentFiles, op);
      } catch (err) {
        if (!(err instanceof VariantOpError)) throw err;
        deps.onError?.(err);
        out({ childId: null, outcome: 'op_error', alpha: null, reason: err.message });
        settle();
        if (dry >= patience) return end('patience');
        continue;
      }

      const childHashes = blobs.hashesOf(childFiles);
      const manifest: VariantManifest = { personalityId: pid, files: childHashes };
      const childId = variantIdOf(manifest);
      if (archive.getVariant(childId)) {
        out({ childId, outcome: 'dedupe', alpha: null, reason: 'already archived' });
        settle();
        if (dry >= patience) return end('patience');
        continue;
      }

      childCount++;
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

      const surface = checkVariantSurface({
        epochRoot: epochRootFiles,
        child: childFiles,
        liveHasSkillsDir: live.hasSkillsDir,
        textChecks: deps.textChecks,
      });
      if (!surface.ok) {
        const leaky = surface.code === 'secret' || surface.code === 'injection_pattern';
        if (!leaky) await blobs.put(childFiles);
        const reason = `surface: ${surface.code} (${surface.detail})`;
        archive.insertVariant({
          ...base,
          op: leaky ? redactOp(op, deps.redact) : op,
          status: 'invalid',
          statusReason: reason,
        });
        out({ childId, outcome: 'invalid', alpha: null, reason });
        settle();
        if (dry >= patience) return end('patience');
        continue;
      }
      const verdict = await deps.checks.validate({ personalityId: pid, files: childFiles });
      await blobs.put(childFiles);
      if (!verdict.ok) {
        const reason = `check: ${verdict.code} (${verdict.detail})`;
        archive.insertVariant({ ...base, op, status: 'invalid', statusReason: reason });
        out({ childId, outcome: 'invalid', alpha: null, reason });
        settle();
        if (dry >= patience) return end('patience');
        continue;
      }

      const genSpent = runCost - genStartCost;
      const allowance = Math.min(
        opts.maxCostUsdPerRun - runCost,
        opts.maxCostUsdPerGeneration - genSpent,
      );
      const report = await evaluate(childId, childFiles, 'train', taskIds, allowance);
      if (report.stoppedBy !== 'complete') {
        const why = report.stoppedBy === 'budget' ? 'budget' : 'eval_error';
        archive.insertVariant({ ...base, op, status: 'deferred', statusReason: why });
        record(childId, report, 'train', 'full');
        out({ childId, outcome: 'deferred', alpha: null, reason: why });
        closeGeneration();
        return end(why === 'budget' ? 'budget' : aborted() ? 'aborted' : 'error');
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
      if (better) admitted++;
      out({
        childId,
        outcome: better ? 'admitted' : 'rejected',
        alpha,
        reason: better ? null : 'no_gain',
      });
      settle();
      if (dry >= patience) return end('patience');
    }

    // --- held-out, once, for the best admitted variant ------------------------
    await heldoutStep();
    return finalise(summary);

    function finalise(s: ClimbSummary): ClimbSummary {
      const best = archive.best(pid, ctx);
      const eligibleNow = archive.eligible(pid, ctx).filter((v) => v.epoch === epoch);
      let top = eligibleNow[0];
      for (const v of eligibleNow) if (top && v.alpha > top.alpha) top = v;
      s.bestId = top?.id ?? best?.id ?? liveId;
      s.bestAlpha = top?.alpha ?? s.rootAlpha;
      s.costUsd = runCost;
      s.mutatorCostUsd = deps.mutatorCostUsd?.() ?? 0;
      return s;
    }

    async function heldoutStep(): Promise<void> {
      const eligibleNow = archive.eligible(pid, ctx).filter((v) => v.epoch === epoch);
      let top = eligibleNow[0];
      for (const v of eligibleNow) if (top && v.alpha > top.alpha) top = v;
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

      // D12: each held-out evaluation writes one query row, recorded as soon as the contender's
      // evaluation returns, so quota cannot be spent unrecorded.
      const contenderFiles = await blobs.load(top.manifest);
      const cReport = await evaluate(
        top.id,
        contenderFiles,
        'heldout',
        undefined,
        opts.maxCostUsdPerRun - runCost,
      );
      const cRow = record(top.id, cReport, 'heldout', 'heldout');
      const recordQuery = (wins: boolean, reasons: string[]): void =>
        archive.recordHeldoutQuery({
          id: newId(),
          personalityId: pid,
          suiteVersion: suite.version,
          variantId: top.id,
          liveVariantId: liveId,
          evaluationId: cRow.id,
          wins,
          reasons,
          createdAt: now(),
        });
      if (cReport.stoppedBy !== 'complete') {
        recordQuery(false, ['incomplete']);
        return;
      }

      let liveRow: EvaluationRow | null = knownLive;
      if (!liveRow) {
        const lReport = await evaluate(
          liveId,
          liveFiles,
          'heldout',
          undefined,
          opts.maxCostUsdPerRun - runCost,
        );
        const stored = record(liveId, lReport, 'heldout', 'heldout');
        if (lReport.stoppedBy !== 'complete') {
          recordQuery(false, ['incomplete']);
          return;
        }
        liveRow = stored;
      }
      const result = verdictOf(cRow, liveRow);
      recordQuery(result.wins, result.reasons);
      summary.heldout = result;
    }
  } catch (err) {
    stop = 'error';
    throw err;
  } finally {
    if (started) archive.endRun(runId, stop, runCost);
    await lock.release();
  }
}

/** A train report rebuilt from archived rows: scores and feedback only (responses are not stored). */
function storedReport(
  archive: SQLiteEvolutionArchive,
  variantId: string,
  ctx: string,
  suite: EvalSuiteRef,
): TrainReport {
  const row = archive.latestEvaluation(variantId, ctx, 'train');
  return {
    suite,
    split: 'train',
    scores: (row?.scores ?? []).map((s) => ({
      taskId: s.taskId,
      score: s.score,
      passed: s.passed,
      method: s.method,
      verified: s.verified,
      feedback: s.feedback,
      response: '',
      toolCalls: [],
      costUsd: s.costUsd,
      error: null,
      flags: [...s.flags],
    })),
    totalCostUsd: row?.costUsd ?? 0,
    stoppedBy: 'complete',
  };
}
