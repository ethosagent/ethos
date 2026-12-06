// Suite run composition (plan 02, C4/C5 + Interfaces), pinned by
// `__tests__/run-eval-suite.test.ts`. Homes, loop assembly and training export
// live in `./eval-suite`.

import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { runPool } from '@ethosagent/batch-runner';
import { ethosDir, resolveEvalSuite } from '@ethosagent/config';
import {
  type AttemptOutcome,
  analyzeRun,
  canonicalJson,
  type EvalFingerprint,
  type EvalLoopHandle,
  type EvalResultSink,
  type EvalSplit,
  fingerprintKey,
  type LoadedTask,
  loadSuite,
  PLACEHOLDER_DIGEST,
  percentile,
  type ResolvedAttempt,
  type RunFingerprint,
  type RunSpec,
  type RunStatus,
  type RunSummary,
  runChecker,
  type SampleResult,
  SEED_POLICY,
  type SuiteManifest,
  SuiteRunner,
  type SuiteScore,
  type SwebenchWorkspaceDocker,
  sampleTasks,
  scoreSuite,
  suiteFingerprintKey,
  suiteHealth,
  suiteStatus,
  taskSetHash,
  workspaceGradedChecker,
} from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { createPersonalityRegistry } from '@ethosagent/personalities';
import { DockerSandbox } from '@ethosagent/sandbox-docker';
import { FsStorage } from '@ethosagent/storage-fs';
import { EthosError, type ModelTierName, type Storage } from '@ethosagent/types';
import { EVAL_DOCKER_UNAVAILABLE } from './eval-docker-unavailable';
import { swebenchBatchGrader } from './eval-public-grader';
import { markPublicRunActive } from './eval-public-runs';
import {
  extractPublicWorkspace,
  harnessDatasetPathOf,
  isPublicSuiteId,
  publicSuitePreflight,
  resolvePublicSuite,
} from './eval-public-suites';
import {
  createEvalLoop,
  type EvalHome,
  type PersonalitySnapshot,
  prepareEvalHome,
  snapshotPersonality,
} from './eval-suite';
import type { WiringConfig } from './index';

export {
  type EvalSuiteListing,
  listEvalSuites,
  listEvalSuitesWith,
  suiteDirs,
} from './eval-suite-list';

/** Built-in suites in the source tree (D2); absent in a bundled build, then user suites only. */
export const BUILTIN_SUITES_DIR = join(import.meta.dirname, '..', '..', '..', 'evals', 'suites');

/**
 * `RunSpec.tierOverride` → the loop's `ModelTierName`. The spec names `fast`,
 * which no `ModelTierName` has; it maps to `trivial`, the cheapest tier.
 */
const TIER_OVERRIDE: Record<NonNullable<RunSpec['tierOverride']>, ModelTierName> = {
  fast: 'trivial',
  deep: 'deep',
};

export interface EvalSuiteProgress {
  runId: string;
  plannedAttempts: number;
  completedAttempts: number;
  /** Agent plus grader cost of the attempts recorded so far, as the runner's budget counts it (D15). */
  spentUsd: number;
  taskId: string;
  outcome: AttemptOutcome;
}

export interface RunEvalSuiteDeps {
  /**
   * Called once the spec is accepted, the attempts are planned and the
   * pre-flight (placeholder image, Docker, public suites) passed, before any attempt starts;
   * never for a refused spec. The web `evalSuite.start` answers its caller
   * with this run id.
   */
  onStart?: (s: { runId: string; plannedAttempts: number }) => void;
  onProgress?: (p: EvalSuiteProgress) => void;
  /** A public suite's post-pool grade round (first batch or a re-grade) started with this many attempts (plan 02b D7). */
  onGrading?: (attempts: number) => void;
  signal?: AbortSignal;
  /** Recorded in the fingerprint (D13); the CLI passes its build version. Absent → `dev`. */
  ethosVersion?: string;
  gitSha?: string;
  /**
   * `--keep-homes` (D5): leave each TRAIN attempt's eval home on disk for
   * inspection. Held-out homes are deleted all the same (U17, D8).
   */
  keepHomes?: boolean;
  /**
   * Where `evals/evals.db`, the eval homes and user suites live; absent →
   * `ethosDir()`. The web host passes its own data dir, so a web run is
   * recorded where `EvalSuiteService` reads.
   */
  dataDir?: string;
}

type EvalSandbox = Pick<DockerSandbox, 'run' | 'isAvailable' | 'contextEndpoint'>;

/** Every collaborator `runEvalSuite` builds, injectable for tests. */
export interface EvalSuiteEnv extends RunEvalSuiteDeps {
  storage: Storage;
  dataDir: string;
  /** `<repo>/evals/suites`; skipped when it does not exist. */
  builtinSuitesDir?: string;
  /** Called once, after every refusal that needs no Docker, so such a refused run never probes it. */
  sandbox: () => Promise<EvalSandbox>;
  createLoop: (config: WiringConfig, home: EvalHome, task: LoadedTask) => Promise<EvalLoopHandle>;
  checker: typeof runChecker;
  /** Seeds a public task's workspace from its instance image (D6); absent → such an attempt is infra. */
  workspaceDocker?: SwebenchWorkspaceDocker;
  /** The host's `DOCKER_HOST`, checked by `publicSuitePreflight`; `runEvalSuite` passes the process's. */
  dockerHost?: string;
  /** `docker ps`/`rm` for the SWE-bench harness's sibling containers; absent → a `DockerSandbox`. */
  harnessContainers?: Pick<DockerSandbox, 'listContainerNames' | 'removeContainer'>;
  /** The host platform for `publicSuitePreflight`; `runEvalSuite` passes the process's. */
  platform?: NodeJS.Platform;
  /** The SWE-bench harness image; absent → `SWEBENCH_HARNESS_IMAGE`. A test seam only. */
  harnessImage?: string;
  now: () => number;
  newRunId: () => string;
  onError?: (e: unknown) => void;
}

export interface ResolvedSuite {
  id: string;
  manifest: SuiteManifest;
  tasks: LoadedTask[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function invalidSpec(cause: string, action: string): EthosError {
  return new EthosError({ code: 'INVALID_INPUT', cause, action });
}

/** Where suites are looked up: built-in first, then `<dataDir>/evals/suites`. */
export type SuiteRoots = Pick<EvalSuiteEnv, 'storage' | 'dataDir' | 'builtinSuitesDir'>;

/** The built-in suites dir when it exists on `storage`, for `SuiteRoots.builtinSuitesDir`. */
export async function builtinSuitesDirOn(storage: Storage): Promise<string | undefined> {
  return (await storage.exists(BUILTIN_SUITES_DIR)) ? BUILTIN_SUITES_DIR : undefined;
}

/** The root holding `<suiteId>/suite.yaml`, built-in first (D2); undefined when none does. */
export async function suiteRootOf(env: SuiteRoots, suiteId: string): Promise<string | undefined> {
  // A public id is reserved: a directory with its name is never loaded (`resolvePublicSuite`).
  if (isPublicSuiteId(suiteId)) return undefined;
  const roots = [env.builtinSuitesDir, join(env.dataDir, 'evals', 'suites')].filter(
    (r): r is string => r !== undefined,
  );
  for (const root of roots) {
    if (await env.storage.exists(join(root, suiteId, 'suite.yaml'))) return root;
  }
  return undefined;
}

/** Load one suite through `loadSuite`; throws when it is missing or does not load. */
export async function resolveSuite(
  env: SuiteRoots,
  suiteId: string,
  split: RunSpec['split'],
): Promise<ResolvedSuite> {
  // A public id names a pinned external yardstick, so it wins over any directory (plan 02b D4).
  if (isPublicSuiteId(suiteId)) return resolvePublicSuite(env, suiteId, split);
  // Built-in first: a reviewed, CI-validated bank wins over a user copy of the same id (D2).
  const root = await suiteRootOf(env, suiteId);
  if (root !== undefined) {
    const bank = await loadSuite({ kind: 'dir', root, storage: env.storage }, suiteId, { split });
    const first = bank.errors[0];
    const loaded = bank.suites[0];
    if (first !== undefined || loaded === undefined) {
      throw invalidSpec(
        `suite "${suiteId}" does not load: ${first ? `${first.file} ${first.path}: ${first.message}` : 'no manifest'}`,
        `Fix it, then check with: ethos eval validate ${suiteId}`,
      );
    }
    return { id: suiteId, manifest: loaded.manifest, tasks: loaded.tasks };
  }
  throw invalidSpec(
    `eval suite "${suiteId}" was not found`,
    `Add it under evals/suites/${suiteId} or ~/.ethos/evals/suites/${suiteId}.`,
  );
}

function imageDigests(tasks: readonly LoadedTask[]): Record<string, string> {
  const images: Record<string, string> = {};
  for (const task of tasks) {
    const ref = task.manifest.env.image;
    images[ref] = ref.slice(ref.indexOf('@') + 1);
  }
  return images;
}

function attemptIdOf(runId: string, taskId: string, attempt: number): string {
  return `${runId}--${taskId.split('/').join('--')}--${attempt}`;
}

/**
 * D9 per suite: the spec's split, or train, held-out and combined for `all`.
 * Each entry carries its suite's own key and validity (R11), so another
 * suite's infra errors or version change never touch this suite's history.
 * D10 (R14): flaky and retired tasks are left out of the headline; flaky ones
 * are listed in `flakyTasks`/`flakyTaskIds`. Validity still counts every attempt.
 */
function perSuiteScores(input: {
  suites: readonly ResolvedSuite[];
  split: RunSpec['split'];
  attemptsPerTask: number;
  rows: ReturnType<SQLiteEvalStore['attempts']>;
  seed: string;
  runStatus: RunStatus;
  fingerprint: RunFingerprint;
  statusOf: (taskId: string) => string | undefined;
}): SuiteScore[] {
  const statuses = new Map<string, string | undefined>();
  const statusOf = (taskId: string) => {
    if (!statuses.has(taskId)) statuses.set(taskId, input.statusOf(taskId));
    return statuses.get(taskId);
  };
  const score = (
    suiteId: string,
    split: EvalSplit | 'all',
    rows: ReturnType<SQLiteEvalStore['attempts']>,
    meta: Pick<SuiteScore, 'fingerprintKey' | 'status' | 'infraErrorRate' | 'coverage'>,
  ): SuiteScore => {
    const flakyTaskIds = [
      ...new Set(rows.filter((r) => statusOf(r.taskId) === 'flaky').map((r) => r.taskId)),
    ].sort();
    const headline = rows.filter((r) => {
      const status = statusOf(r.taskId);
      return status !== 'flaky' && status !== 'retired';
    });
    return {
      ...scoreSuite(suiteId, split, headline, input.seed, meta),
      flakyTasks: flakyTaskIds.length,
      flakyTaskIds,
    };
  };
  const scores: SuiteScore[] = [];
  for (const suite of input.suites) {
    const own = input.rows.filter((r) => r.suiteId === suite.id);
    const plannedAttempts = suite.tasks.length * input.attemptsPerTask;
    const meta = {
      fingerprintKey: suiteFingerprintKey(input.fingerprint, suite.id) ?? '',
      status: suiteStatus({ runStatus: input.runStatus, plannedAttempts, attempts: own }),
      // U6: why the suite is (in)valid, for the channel notice.
      ...suiteHealth({ plannedAttempts, attempts: own }),
    };
    if (input.split !== 'all') {
      scores.push(score(suite.id, input.split, own, meta));
      continue;
    }
    for (const part of ['train', 'heldout'] satisfies EvalSplit[]) {
      if (!suite.tasks.some((t) => t.split === part)) continue;
      scores.push(
        score(
          suite.id,
          part,
          own.filter((r) => r.split === part),
          meta,
        ),
      );
    }
    scores.push(score(suite.id, 'all', own, meta));
  }
  return scores;
}

/**
 * D15 projection input: p90 attempt cost of the suites' last valid runs, else
 * the largest per-attempt cap — the only bound an attempt is held to, so the
 * run cannot overspend (pinned by 'never spends past the run budget').
 */
function projectedAttemptCost(store: SQLiteEvalStore, suites: readonly ResolvedSuite[]): number {
  const history: number[] = [];
  for (const suite of suites) {
    const last = store.latestRun(suite.id, { status: 'valid' });
    if (!last) continue;
    for (const row of store.attempts(last.runId)) {
      if (row.suiteId === suite.id) history.push(row.costUsd);
    }
  }
  if (history.length > 0) return percentile(history, 90);
  return Math.max(0, ...suites.flatMap((s) => s.tasks.map((t) => t.manifest.budget.maxCostUsd)));
}

/** Per-task pass rate (c/n), `infra_error` excluded (D10). */
function passRates(rows: ReturnType<SQLiteEvalStore['attempts']>): Map<string, number> {
  const cells = new Map<string, { c: number; n: number }>();
  for (const row of rows) {
    if (row.outcome === 'infra_error') continue;
    const cell = cells.get(row.taskId) ?? { c: 0, n: 0 };
    cell.n += 1;
    if (row.outcome === 'pass') cell.c += 1;
    cells.set(row.taskId, cell);
  }
  return new Map([...cells].map(([id, cell]) => [id, cell.c / cell.n]));
}

/**
 * D11: draw the sample with `sampleTasks` from the full banks. Statuses come
 * from `eval_task_status`; the cost estimate is the p90 attempt cost of each
 * suite's last valid weekly run, else the largest per-task cap, times the
 * spec's attempts. Sentinels compare that weekly run with the latest valid run.
 * Returns the suites cut to their sampled tasks (empty suites dropped).
 */
function sampleSuites(
  dataDir: string,
  suites: readonly ResolvedSuite[],
  spec: RunSpec & { sample: NonNullable<RunSpec['sample']> },
): { suites: ResolvedSuite[]; sample: SampleResult } {
  const store = new SQLiteEvalStore(evalsDbPath(dataDir));
  try {
    const costs: number[] = [];
    const baseline = new Map<string, number>();
    const latest = new Map<string, number>();
    for (const suite of suites) {
      const weekly = store.latestRun(suite.id, { status: 'valid', trigger: 'weekly' });
      if (!weekly) continue;
      const weeklyRows = store.attempts(weekly.runId).filter((r) => r.suiteId === suite.id);
      for (const row of weeklyRows) costs.push(row.costUsd);
      const last = store.latestRun(suite.id, { status: 'valid' });
      if (!last || last.runId === weekly.runId) continue;
      for (const [id, rate] of passRates(weeklyRows)) baseline.set(id, rate);
      const lastRows = store.attempts(last.runId).filter((r) => r.suiteId === suite.id);
      for (const [id, rate] of passRates(lastRows)) latest.set(id, rate);
    }
    const cap = Math.max(
      0,
      ...suites.flatMap((s) => s.tasks.map((t) => t.manifest.budget.maxCostUsd)),
    );
    const sample = sampleTasks({
      tasks: suites.flatMap((s) =>
        s.tasks.map((t) => ({
          id: t.manifest.id,
          personality: t.manifest.personality,
          category: t.manifest.category,
          split: t.split,
        })),
      ),
      statusOf: (id) => store.taskStatus(id)?.status,
      samplePerPersonality: spec.sample.perPersonality,
      seed: spec.sample.seed,
      budgetUsdLeft: spec.budgetUsd,
      ...(costs.length > 0 ? { p90CostPerTask: percentile(costs, 90) * spec.attempts } : {}),
      perTaskBudgetCapUsd: cap * spec.attempts,
      recent: { baseline, latest },
    });
    const picked = new Set(sample.taskIds);
    const cut = suites
      .map((s) => ({ ...s, tasks: s.tasks.filter((t) => picked.has(t.manifest.id)) }))
      .filter((s) => s.tasks.length > 0);
    return { suites: cut, sample };
  } finally {
    store.close();
  }
}

/**
 * Run `spec` with explicit collaborators. One `runEvalSuite` call is one
 * `eval_runs` row, one budget and one pool, however many suites it covers;
 * the row's fingerprint holds one D13 fingerprint per suite.
 */
export async function runEvalSuiteWith(
  config: WiringConfig,
  spec: RunSpec,
  env: EvalSuiteEnv,
): Promise<RunSummary> {
  // The re-import guard is taken before any suite loads and released on every exit, a pre-flight
  // refusal included; pinned by `eval-public-preflight.test.ts` ('the public run mark spans ...').
  const releases = spec.suites.filter(isPublicSuiteId).map((id) => markPublicRunActive(id));
  try {
    return await runMarkedEvalSuite(config, spec, env);
  } finally {
    for (const release of releases) release();
  }
}

async function runMarkedEvalSuite(
  config: WiringConfig,
  spec: RunSpec,
  env: EvalSuiteEnv,
): Promise<RunSummary> {
  if (spec.suites.length === 0) {
    throw invalidSpec('eval run names no suite', 'Pass at least one suite id.');
  }
  if (!Number.isInteger(spec.attempts) || spec.attempts < 1) {
    throw invalidSpec(
      `attempts must be a positive integer (got ${spec.attempts})`,
      'Pass attempts ≥ 1.',
    );
  }
  // A NaN budget makes every `projected > budgetUsd` false, so it would remove the cap.
  if (!Number.isFinite(spec.budgetUsd) || spec.budgetUsd <= 0) {
    throw invalidSpec(
      `budgetUsd must be a finite amount above 0 (got ${spec.budgetUsd})`,
      'Pass a budget in USD, such as 5.',
    );
  }
  if (!Number.isInteger(spec.concurrency) || spec.concurrency < 1) {
    throw invalidSpec(
      `concurrency must be a positive integer (got ${spec.concurrency})`,
      'Pass concurrency ≥ 1.',
    );
  }

  const { storage, dataDir } = env;
  const suites: ResolvedSuite[] = [];
  for (const suiteId of spec.suites) {
    suites.push(await resolveSuite(env, suiteId, spec.split));
  }

  const registry = await createPersonalityRegistry({ storage, userPersonalitiesDir: dataDir });
  await registry.loadFromDirectory(join(dataDir, 'personalities'));
  const snaps = new Map<string, PersonalitySnapshot>();
  for (const suite of suites) {
    const id = suite.manifest.personality;
    if (snaps.has(id)) continue;
    const described = registry.describe(id);
    if (!described) {
      throw new EthosError({
        code: 'PERSONALITY_NOT_FOUND',
        cause: `personality "${id}" is not installed (it is retired as a built-in)`,
        action: `copy extensions/personalities/data/archived/${id} to ~/.ethos/personalities/${id}, or skip this suite`,
      });
    }
    const soulFile = described.config.soulFile;
    const personalityDir = described.builtin && soulFile ? dirname(soulFile) : undefined;
    // Snapshotted once per run (D5): every attempt of this personality gets these bytes.
    snaps.set(
      id,
      await snapshotPersonality(storage, dataDir, id, personalityDir ? { personalityDir } : {}),
    );
  }

  const runId = env.newRunId();
  const runSeed = runId;
  const model = spec.modelOverride ?? config.model;
  const loopConfig: WiringConfig = { ...config, model };

  const fingerprint: RunFingerprint = { suites: {} };
  for (const suite of suites) {
    const personalityId = suite.manifest.personality;
    const snap = snaps.get(personalityId);
    if (!snap) throw new Error(`no snapshot for personality ${personalityId}`);
    const suiteFingerprint: EvalFingerprint = {
      ethosVersion: env.ethosVersion ?? 'dev',
      ...(env.gitSha !== undefined ? { gitSha: env.gitSha } : {}),
      provider: config.provider,
      model,
      ...(spec.tierOverride !== undefined ? { tierOverride: spec.tierOverride } : {}),
      personalityId,
      personalityHash: snap.hash,
      toolsetHash: sha256(snap.files.get(`personalities/${personalityId}/toolset.yaml`) ?? ''),
      suiteVersion: suite.manifest.version,
      taskSetHash: taskSetHash(suite.tasks),
      images: imageDigests(suite.tasks),
      // No temperature is sent to the loop: the provider default applies.
      temperature: null,
      seedPolicy: SEED_POLICY,
    };
    fingerprint.suites[suite.id] = suiteFingerprint;
  }
  const runFingerprintKey = fingerprintKey(fingerprint);

  // The fingerprint above covers each full bank, so a nightly sample keeps the
  // suite's key and `changed` names config changes, not a different draw (D13).
  const drawn =
    spec.sample !== undefined
      ? sampleSuites(dataDir, suites, { ...spec, sample: spec.sample })
      : undefined;
  const planned = drawn?.suites ?? suites;

  const attempts: ResolvedAttempt[] = [];
  for (const suite of planned) {
    for (const task of suite.tasks) {
      for (let attempt = 1; attempt <= spec.attempts; attempt++) {
        attempts.push({
          attemptId: attemptIdOf(runId, task.manifest.id, attempt),
          task,
          suiteId: suite.id,
          attempt,
        });
      }
    }
  }
  if (attempts.length === 0) {
    throw invalidSpec(
      `no ${spec.split === 'all' ? '' : `${spec.split} `}task in suite(s) ${spec.suites.join(', ')}`,
      'Pick a split the suites have tasks in.',
    );
  }
  const firstSnap = snaps.values().next().value;
  if (!firstSnap) throw new Error('no personality snapshot');

  // Pre-flight (final review I1): refuse before any paid attempt what would
  // only come back as infra_error rows. A task "needs the sandbox" when its
  // checker grades the workspace (`workspaceGradedChecker`, the D4 gate's rule).
  const sandboxed = planned.flatMap((s) =>
    s.tasks.filter((t) => workspaceGradedChecker(t.manifest.checker) !== null),
  );
  const placeholder = sandboxed.find((t) => PLACEHOLDER_DIGEST.test(t.manifest.env.image));
  if (placeholder !== undefined) {
    throw invalidSpec(
      `task ${placeholder.manifest.id} runs its checker on ${placeholder.manifest.env.image}, the unpublished placeholder digest`,
      'Publish the eval image and pin its digest in the suite, or leave the task out of the run.',
    );
  }
  // `env.sandbox` is probed at most once, however many refusals ask for it.
  let probed: Promise<EvalSandbox> | undefined;
  const getSandbox = (): Promise<EvalSandbox> => {
    probed ??= env.sandbox();
    return probed;
  };
  await publicSuitePreflight({
    config,
    suiteIds: planned.map((s) => s.id),
    sandbox: getSandbox,
    dockerHost: env.dockerHost,
    platform: env.platform ?? process.platform,
    ...(env.harnessImage !== undefined ? { harnessImage: env.harnessImage } : {}),
  });
  const publicSuite = planned.find((s) => isPublicSuiteId(s.id));
  const sandbox = await getSandbox();
  if (sandboxed.length > 0 && !sandbox.isAvailable()) {
    // The web start's refusal text (`EvalSuiteService.start`), so CLI, cron and web say one thing.
    throw new EthosError({ code: 'INVALID_INPUT', ...EVAL_DOCKER_UNAVAILABLE });
  }

  try {
    env.onStart?.({ runId, plannedAttempts: attempts.length });
  } catch (err) {
    // A start listener's failure is not the run's: it goes on.
    env.onError?.(err);
  }

  const runDir = join(dataDir, 'evals', 'homes', runId);
  const store = new SQLiteEvalStore(evalsDbPath(dataDir));
  try {
    store.setRunMeta(runId, {
      specJson: JSON.stringify({
        ...spec,
        runSeed,
        taskIds: [...new Set(attempts.map((a) => a.task.manifest.id))],
        // Planned tasks per suite, so `publishableReport` can judge one suite (R12).
        suiteTaskIds: Object.fromEntries(
          planned.map((suite) => [suite.id, suite.tasks.map((t) => t.manifest.id)]),
        ),
        // D11: recently regressed tasks left out of the sample, shown unscored.
        ...(drawn !== undefined
          ? { sampleSizes: drawn.sample.sizeByPersonality, sentinelTaskIds: drawn.sample.sentinels }
          : {}),
      }),
      fingerprintJson: canonicalJson(fingerprint),
      fingerprintKey: runFingerprintKey,
    });

    let completed = 0;
    let spentUsd = 0;
    let summary: RunSummary | undefined;
    const sink: EvalResultSink = {
      startRun: (row) => store.startRun(row),
      recordAttempt: (row) => {
        store.recordAttempt(row);
        completed += 1;
        spentUsd += row.costUsd + row.graderCostUsd;
        try {
          env.onProgress?.({
            runId,
            plannedAttempts: attempts.length,
            completedAttempts: completed,
            spentUsd,
            taskId: row.taskId,
            outcome: row.outcome,
          });
        } catch (err) {
          // A progress consumer's failure is not the store's: the run goes on.
          env.onError?.(err);
        }
      },
      finishRun: (id, fin) => {
        summary = {
          runId: id,
          status: fin.status,
          ...(fin.stopReason !== undefined ? { stopReason: fin.stopReason } : {}),
          fingerprintKey: runFingerprintKey,
          perSuite: perSuiteScores({
            suites: planned,
            split: spec.split,
            attemptsPerTask: spec.attempts,
            rows: store.attempts(id),
            seed: runSeed,
            runStatus: fin.status,
            fingerprint,
            statusOf: (taskId) => store.taskStatus(taskId)?.status,
          }),
          spentUsd: fin.spentUsd,
          infraErrorRate: fin.infraErrorRate,
        };
        store.finishRun(id, { ...fin, summaryJson: JSON.stringify(summary) });
      },
      existingAttempts: (id) => store.existingAttempts(id),
    };

    const runner = new SuiteRunner({
      pool: runPool,
      sink,
      // Per personality, not the spec's single `personalitySnap`: a run may span suites.
      prepareHome: async (attemptId, _snap, task) => {
        const snap = snaps.get(task.manifest.personality) ?? firstSnap;
        const home = await prepareEvalHome(
          storage,
          runDir,
          attemptId,
          snap,
          join(task.dir, 'fixture'),
          task.manifest.env.seedMemory ?? [],
        );
        if (task.manifest.source.kind === 'public') {
          try {
            if (env.workspaceDocker === undefined)
              throw new Error('no docker to extract the workspace');
            await extractPublicWorkspace({
              docker: env.workspaceDocker,
              storage,
              task,
              workspaceDir: home.workspace,
              allowedRoot: runDir,
              attemptId,
            });
          } catch (err) {
            await home.dispose();
            throw err;
          }
        }
        // U17/D8: only train homes survive --keep-homes; a held-out home (its
        // transcript) is always disposed. Enforced here, pinned by
        // `__tests__/run-eval-suite.test.ts` ('keeps train homes and deletes held-out homes').
        return env.keepHomes === true && task.split === 'train'
          ? { ...home, dispose: async () => {} }
          : home;
      },
      createLoop: (home, task) => env.createLoop(loopConfig, home, task),
      checker: env.checker,
      now: env.now,
      ...(env.onError !== undefined ? { onError: env.onError } : {}),
      // D7/D9: a public suite's attempts are graded in one post-pool harness batch.
      ...(publicSuite !== undefined
        ? {
            batchGrader: swebenchBatchGrader({
              sandbox,
              containers: env.harnessContainers ?? new DockerSandbox(),
              storage,
              runDir,
              runId,
              model,
              graderWorkers: resolveEvalSuite(config).public.swebenchVerified.graderWorkers,
              harnessDatasetPath: harnessDatasetPathOf(dataDir, publicSuite.id),
              ...(env.harnessImage !== undefined ? { harnessImage: env.harnessImage } : {}),
              ...(env.onGrading !== undefined ? { onGrading: env.onGrading } : {}),
              ...(env.onError !== undefined ? { onError: env.onError } : {}),
            }),
          }
        : {}),
    });

    await runner.run(
      {
        runId,
        runSeed,
        trigger: spec.trigger,
        budgetUsd: spec.budgetUsd,
        // D19: capped by `evalSuite.maxConcurrency` (default 16, `EVAL_SUITE_DEFAULTS`).
        concurrency: Math.max(
          1,
          Math.min(spec.concurrency, resolveEvalSuite(config).maxConcurrency),
        ),
        plannedAttempts: attempts.length,
        p90CostPerTask: projectedAttemptCost(store, planned),
        attempts,
        storage,
        runDir,
        personalitySnap: firstSnap,
        agentModel: model,
        sandbox,
        ...(spec.tierOverride !== undefined
          ? { tierOverride: TIER_OVERRIDE[spec.tierOverride] }
          : {}),
        // No judge provider is configurable yet, so none is passed: a rubric
        // checker then reports infra_error (`resolveRubricJudge`), never a fail.
      },
      env.signal,
    );
    if (!summary) throw new Error(`eval run ${runId} finished without a summary`);
    // Every finished run is analyzed here, once, with the store that recorded
    // it (plan 02 F1): task statuses and alerts land before the caller reads
    // them. The run is already recorded, so a failed analysis is reported, not thrown.
    try {
      analyzeRun(runId, { store, now: env.now });
    } catch (err) {
      env.onError?.(err);
    }
    return summary;
  } finally {
    store.close();
  }
}

/** A `DockerSandbox` probed with `docker info` (5 s cap): the check every suite run's sandbox makes. */
async function probedDockerSandbox(): Promise<DockerSandbox> {
  const sandbox = new DockerSandbox();
  await sandbox.init();
  return sandbox;
}

/**
 * Whether the Docker daemon answers, by the same probe `runEvalSuite`'s
 * sandbox makes. Without it every attempt's checker reports `infra_error`
 * ("Docker not available", `runInCheckerSandbox`), so the run would be invalid.
 */
export async function evalDockerAvailable(): Promise<boolean> {
  return (await probedDockerSandbox()).isAvailable();
}

/**
 * Run the named suites against the operator's config and record the run in
 * `<ethosDir>/evals/evals.db` (plan 02, "Interfaces offered to other plans").
 */
export async function runEvalSuite(
  config: WiringConfig,
  spec: RunSpec,
  deps: RunEvalSuiteDeps = {},
): Promise<RunSummary> {
  const storage = new FsStorage();
  const builtin = await builtinSuitesDirOn(storage);
  return runEvalSuiteWith(config, spec, {
    ...deps,
    storage,
    dataDir: deps.dataDir ?? ethosDir(),
    ...(builtin !== undefined ? { builtinSuitesDir: builtin } : {}),
    sandbox: probedDockerSandbox,
    workspaceDocker: new DockerSandbox(),
    // Read here on purpose: wiring is the composition root (ARCHITECTURE.md, Law 3), and the
    // pre-flight takes the value injected so it stays testable without the environment.
    dockerHost: process.env.DOCKER_HOST,
    createLoop: async (cfg, home, task) => {
      const result = await createEvalLoop(cfg, home, task);
      return { loop: result.loop, dispose: result.dispose };
    },
    checker: runChecker,
    now: Date.now,
    newRunId: randomUUID,
  });
}
