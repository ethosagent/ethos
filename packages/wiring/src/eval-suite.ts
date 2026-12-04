// D5 — per-attempt eval home and loop assembly (`createEvalLoop`), pinned by
// `__tests__/eval-home.test.ts`; and the suite run composition
// (`runEvalSuite`), pinned by `__tests__/run-eval-suite.test.ts`.

import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { runPool } from '@ethosagent/batch-runner';
import { ethosDir } from '@ethosagent/config';
import {
  type AttemptOutcome,
  CHECKER_CPU_CAP,
  CHECKER_MEMORY_MB_CAP,
  canonicalJson,
  ceilingOf,
  type EvalFingerprint,
  type EvalLoopHandle,
  type EvalResultSink,
  type EvalSplit,
  fingerprintKey,
  type LoadedTask,
  loadSuite,
  percentile,
  type ResolvedAttempt,
  type RunFingerprint,
  type RunSpec,
  type RunStatus,
  type RunSummary,
  runChecker,
  SEED_POLICY,
  type SuiteManifest,
  SuiteRunner,
  type SuiteScore,
  scoreSuite,
  suiteFingerprintKey,
  suiteStatus,
  type TrainingAttemptRow,
  taskSetHash,
  trainingRows,
} from '@ethosagent/eval-harness';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { createPersonalityRegistry } from '@ethosagent/personalities';
import { DockerSandbox } from '@ethosagent/sandbox-docker';
import { FsStorage } from '@ethosagent/storage-fs';
import { EthosError, type Logger, type ModelTierName, type Storage } from '@ethosagent/types';
import { type CreateAgentLoopResult, createAgentLoop, type WiringConfig } from './index';

const SNAPSHOT_FILES = new Set(['SOUL.md', 'toolset.yaml', 'config.yaml']);

export interface EvalHome {
  root: string;
  workspace: string;
  personalityHash: string;
  /** Set by `createEvalLoop` when memory is forced to markdown for isolation. */
  memoryFingerprint?: string;
  /** Optional logger for assembly timing (tests inject this on the home). */
  logger?: Logger;
  dispose(): Promise<void>;
}

/** Options for `createEvalLoop`. Tests pass `disableDocker`; production omits them. */
export interface CreateEvalLoopOptions {
  disableDocker?: boolean;
}

export type PersonalitySnapshot = { files: Map<string, string>; hash: string };

function relPath(dataDir: string, abs: string): string {
  return relative(dataDir, abs).split(/[/\\]/).join('/');
}

function isSkillRelPath(rel: string): boolean {
  return rel.startsWith('skills/') || rel.includes('/skills/');
}

function hashSnapshot(files: Map<string, string>): string {
  const digest = createHash('sha256');
  for (const path of [...files.keys()].sort()) {
    digest.update(path);
    digest.update(files.get(path) ?? '');
  }
  return digest.digest('hex');
}

function rejectUnsafeSeedPath(seedFile: string): void {
  if (seedFile.length === 0 || seedFile.startsWith('/') || /^[A-Za-z]:[\\/]/.test(seedFile)) {
    throw new Error(`seedMemory path must be relative under the fixture: ${seedFile}`);
  }
  if (seedFile.split(/[/\\]/).some((part) => part === '..')) {
    throw new Error(`seedMemory path must not contain ..: ${seedFile}`);
  }
}

async function collectTree(
  storage: Storage,
  dir: string,
  dataDir: string,
  files: Map<string, string>,
  opts?: { skipNames?: Set<string> },
): Promise<void> {
  if (!(await storage.exists(dir))) return;
  const skip = opts?.skipNames;
  for (const entry of await storage.listEntries(dir)) {
    const abs = join(dir, entry.name);
    if (entry.isDir) {
      await collectTree(storage, abs, dataDir, files, opts);
      continue;
    }
    if (skip?.has(entry.name)) continue;
    const bytes = await storage.readBytes(abs);
    if (bytes === null) continue;
    files.set(relPath(dataDir, abs), Buffer.from(bytes).toString('latin1'));
  }
}

async function writePath(storage: Storage, path: string, content: string): Promise<void> {
  await storage.mkdir(dirname(path));
  await storage.write(path, content);
}

async function writeBytesPath(storage: Storage, path: string, content: Uint8Array): Promise<void> {
  await storage.mkdir(dirname(path));
  await storage.write(path, content);
}

async function copyTree(storage: Storage, srcDir: string, destDir: string): Promise<void> {
  if (!(await storage.exists(srcDir))) return;
  await storage.mkdir(destDir);
  for (const entry of await storage.listEntries(srcDir)) {
    const src = join(srcDir, entry.name);
    const dest = join(destDir, entry.name);
    if (entry.isDir) {
      await copyTree(storage, src, dest);
    } else {
      const bytes = await storage.readBytes(src);
      if (bytes !== null) {
        await writeBytesPath(storage, dest, bytes);
      }
    }
  }
}

function personalityIdFromSnapshot(snap: PersonalitySnapshot): string {
  for (const path of snap.files.keys()) {
    const match = /^personalities\/([^/]+)\//.exec(path);
    if (match?.[1]) return match[1];
  }
  throw new Error('PersonalitySnapshot has no personalities/<id>/ path');
}

/**
 * `opts.personalityDir` snapshots a personality that lives outside
 * `<dataDir>/personalities/` (a built-in); its files are keyed
 * `personalities/<id>/…` exactly like an installed one.
 */
export async function snapshotPersonality(
  storage: Storage,
  dataDir: string,
  personalityId: string,
  opts: { personalityDir?: string } = {},
): Promise<PersonalitySnapshot> {
  const files = new Map<string, string>();
  const installedDir = join(dataDir, 'personalities', personalityId);
  const personalityDir = opts.personalityDir ?? installedDir;
  if (!(await storage.exists(personalityDir))) {
    throw new Error(`Personality ${personalityId} is not installed under ${personalityDir}`);
  }
  // Rebase keys from the source dir onto `personalities/<id>/` under dataDir.
  const own = new Map<string, string>();
  for (const name of SNAPSHOT_FILES) {
    const abs = join(personalityDir, name);
    const content = await storage.read(abs);
    if (content !== null) {
      own.set(relPath(personalityDir, abs), content);
    }
  }
  await collectTree(storage, join(personalityDir, 'skills'), personalityDir, own);
  const prefix = relPath(dataDir, installedDir);
  for (const [rel, content] of own) {
    files.set(`${prefix}/${rel}`, content);
  }
  const globalSkills = join(dataDir, 'skills');
  await collectTree(storage, globalSkills, dataDir, files);
  const hash = hashSnapshot(files);
  return { files, hash };
}

export async function prepareEvalHome(
  storage: Storage,
  runDir: string,
  attemptId: string,
  snap: PersonalitySnapshot,
  fixtureDir: string,
  seedMemory: string[],
): Promise<EvalHome> {
  const root = join(runDir, attemptId);
  const workspace = join(root, 'workspace');
  const personalityId = personalityIdFromSnapshot(snap);

  for (const [rel, content] of snap.files) {
    const path = join(root, ...rel.split('/'));
    if (isSkillRelPath(rel)) {
      await writeBytesPath(storage, path, Uint8Array.from(Buffer.from(content, 'latin1')));
    } else {
      await writePath(storage, path, content);
    }
  }

  await copyTree(storage, fixtureDir, workspace);

  for (const seedFile of seedMemory) {
    rejectUnsafeSeedPath(seedFile);
    const seeded = await storage.readBytes(join(fixtureDir, seedFile));
    if (seeded === null) {
      throw new Error(`seedMemory file ${seedFile} is missing under ${fixtureDir}`);
    }
    const seedDest = join(root, 'personalities', personalityId, ...seedFile.split('/'));
    await writeBytesPath(storage, seedDest, seeded);
  }

  const dispose = async (): Promise<void> => {
    if (await storage.exists(root)) {
      await storage.remove(root, { recursive: true });
    }
  };

  return {
    root,
    workspace,
    personalityHash: snap.hash,
    dispose,
  };
}

export interface TrainingAttemptReader {
  attempts(runId: string): TrainingAttemptRow[];
}

/** Train, non-public attempt rows only; held-out rows are dropped, public or unknown-split rows throw (D8.3, `trainingRows`). */
export function exportTrainingRecords(
  runId: string,
  reader: TrainingAttemptReader,
): TrainingAttemptRow[] {
  return trainingRows(reader.attempts(runId));
}

/**
 * The operator's `WiringConfig` narrowed for one eval attempt (D6 agent sandbox).
 * - `execution.allowLocalFallback` is forced `false`: an eval never runs exec
 *   tools un-sandboxed on the host (`resolveExecutionPosture` honours it).
 * - `execution.docker.image` is the task's digest-pinned `env.image`.
 * - `execution.docker.cpu` / `.memoryMb` are the D10 ceilings (3 × spec, host
 *   capped) of the task's `env.cpu` / `env.memoryMb`; `createExecutionRouting`
 *   (compose-tools.ts) forwards both to the docker `ExecutionBackendConfig`.
 * Pinned by `eval-home.test.ts` ('evalWiringConfig (D6 agent sandbox)' and
 * 'passes the task docker image into the loop').
 *
 * Limitation: the task's `env.network` is NOT applied to the agent sandbox.
 * The container network comes only from the personality's `safety.network`
 * (`resolveNetworkMode`, extensions/execution-docker); no per-loop seam can
 * narrow it without a compose-tools change.
 */
export function evalWiringConfig(config: WiringConfig, task: LoadedTask): WiringConfig {
  const env = task.manifest.env;
  const cpu = ceilingOf(env.cpu, CHECKER_CPU_CAP);
  const memoryMb = ceilingOf(env.memoryMb, CHECKER_MEMORY_MB_CAP);
  return {
    ...config,
    memory: 'markdown',
    memoryVault: undefined,
    personality: task.manifest.personality,
    execution: {
      ...config.execution,
      allowLocalFallback: false,
      docker: {
        ...config.execution?.docker,
        image: env.image,
        ...(cpu !== undefined ? { cpu } : {}),
        ...(memoryMb !== undefined ? { memoryMb } : {}),
      },
    },
  };
}

export async function createEvalLoop(
  config: WiringConfig,
  home: EvalHome,
  task: LoadedTask,
  loopOpts?: CreateEvalLoopOptions,
): Promise<CreateAgentLoopResult> {
  const started = performance.now();
  const forced = 'markdown' as const;
  if (config.memory === 'vault') {
    home.memoryFingerprint = 'memory:markdown(forced-from-vault)';
  } else {
    home.memoryFingerprint = `memory:${forced}`;
  }

  const evalConfig = evalWiringConfig(config, task);

  const result = await createAgentLoop(evalConfig, {
    dataDir: home.root,
    workingDir: home.workspace,
    disablePostTurnLearning: true,
    oneShot: true,
    profile: 'cli',
    logger: home.logger,
    disableDocker: loopOpts?.disableDocker === true,
  });

  const ms = performance.now() - started;
  home.logger?.info(`createEvalLoop: assembly ${ms.toFixed(1)}ms`);
  return result;
}

// ---------------------------------------------------------------------------
// runEvalSuite — compose one suite run (plan 02, C4/C5 + Interfaces)
// ---------------------------------------------------------------------------

/**
 * Upper bound on a run's attempt concurrency (D15). Replaced by
 * `evalSuite.maxConcurrency` when the config block lands (plan 02, F2).
 */
export const EVAL_SUITE_MAX_CONCURRENCY = 16;

/** Built-in suites in the source tree (D2); absent in a bundled build, then user suites only. */
const BUILTIN_SUITES_DIR = join(import.meta.dirname, '..', '..', '..', 'evals', 'suites');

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
  taskId: string;
  outcome: AttemptOutcome;
}

export interface RunEvalSuiteDeps {
  onProgress?: (p: EvalSuiteProgress) => void;
  signal?: AbortSignal;
  /** Recorded in the fingerprint (D13); the CLI passes its build version. Absent → `dev`. */
  ethosVersion?: string;
  gitSha?: string;
}

type EvalSandbox = Pick<DockerSandbox, 'run' | 'isAvailable'>;

/** Every collaborator `runEvalSuite` builds, injectable for tests. */
export interface EvalSuiteEnv extends RunEvalSuiteDeps {
  storage: Storage;
  dataDir: string;
  /** `<repo>/evals/suites`; skipped when it does not exist. */
  builtinSuitesDir?: string;
  /** Called once, after every refusal, so a refused run never probes Docker. */
  sandbox: () => Promise<EvalSandbox>;
  createLoop: (config: WiringConfig, home: EvalHome, task: LoadedTask) => Promise<EvalLoopHandle>;
  checker: typeof runChecker;
  now: () => number;
  newRunId: () => string;
  onError?: (e: unknown) => void;
}

interface ResolvedSuite {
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

async function resolveSuite(
  env: EvalSuiteEnv,
  suiteId: string,
  split: RunSpec['split'],
): Promise<ResolvedSuite> {
  // Built-in first: a reviewed, CI-validated bank wins over a user copy of the same id (D2).
  const roots = [env.builtinSuitesDir, join(env.dataDir, 'evals', 'suites')].filter(
    (r): r is string => r !== undefined,
  );
  for (const root of roots) {
    if (!(await env.storage.exists(join(root, suiteId, 'suite.yaml')))) continue;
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
 */
function perSuiteScores(input: {
  suites: readonly ResolvedSuite[];
  split: RunSpec['split'];
  attemptsPerTask: number;
  rows: ReturnType<SQLiteEvalStore['attempts']>;
  seed: string;
  runStatus: RunStatus;
  fingerprint: RunFingerprint;
}): SuiteScore[] {
  const scores: SuiteScore[] = [];
  for (const suite of input.suites) {
    const own = input.rows.filter((r) => r.suiteId === suite.id);
    const meta = {
      fingerprintKey: suiteFingerprintKey(input.fingerprint, suite.id) ?? '',
      status: suiteStatus({
        runStatus: input.runStatus,
        plannedAttempts: suite.tasks.length * input.attemptsPerTask,
        attempts: own,
      }),
    };
    if (input.split !== 'all') {
      scores.push(scoreSuite(suite.id, input.split, own, input.seed, meta));
      continue;
    }
    for (const part of ['train', 'heldout'] satisfies EvalSplit[]) {
      if (!suite.tasks.some((t) => t.split === part)) continue;
      scores.push(
        scoreSuite(
          suite.id,
          part,
          own.filter((r) => r.split === part),
          input.seed,
          meta,
        ),
      );
    }
    scores.push(scoreSuite(suite.id, 'all', own, input.seed, meta));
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
  if (spec.sample !== undefined) {
    // Seam: plan 02 F1 adds the sampler (`sampler.ts`) and applies it here.
    throw invalidSpec(
      'eval run sampling is not available yet',
      'Run the full suite (omit sample) until the sampler lands.',
    );
  }
  if (spec.suites.length === 0) {
    throw invalidSpec('eval run names no suite', 'Pass at least one suite id.');
  }
  if (!Number.isInteger(spec.attempts) || spec.attempts < 1) {
    throw invalidSpec(
      `attempts must be a positive integer (got ${spec.attempts})`,
      'Pass attempts ≥ 1.',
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

  const attempts: ResolvedAttempt[] = [];
  for (const suite of suites) {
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

  const sandbox = await env.sandbox();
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
          suites.map((suite) => [suite.id, suite.tasks.map((t) => t.manifest.id)]),
        ),
      }),
      fingerprintJson: canonicalJson(fingerprint),
      fingerprintKey: runFingerprintKey,
    });

    let completed = 0;
    let summary: RunSummary | undefined;
    const sink: EvalResultSink = {
      startRun: (row) => store.startRun(row),
      recordAttempt: (row) => {
        store.recordAttempt(row);
        completed += 1;
        try {
          env.onProgress?.({
            runId,
            plannedAttempts: attempts.length,
            completedAttempts: completed,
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
          fingerprintKey: runFingerprintKey,
          perSuite: perSuiteScores({
            suites,
            split: spec.split,
            attemptsPerTask: spec.attempts,
            rows: store.attempts(id),
            seed: runSeed,
            runStatus: fin.status,
            fingerprint,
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
      prepareHome: (attemptId, _snap, task) => {
        const snap = snaps.get(task.manifest.personality) ?? firstSnap;
        return prepareEvalHome(
          storage,
          runDir,
          attemptId,
          snap,
          join(task.dir, 'fixture'),
          task.manifest.env.seedMemory ?? [],
        );
      },
      createLoop: (home, task) => env.createLoop(loopConfig, home, task),
      checker: env.checker,
      now: env.now,
      ...(env.onError !== undefined ? { onError: env.onError } : {}),
    });

    await runner.run(
      {
        runId,
        runSeed,
        trigger: spec.trigger,
        budgetUsd: spec.budgetUsd,
        concurrency: Math.max(1, Math.min(spec.concurrency, EVAL_SUITE_MAX_CONCURRENCY)),
        plannedAttempts: attempts.length,
        p90CostPerTask: projectedAttemptCost(store, suites),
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
    return summary;
  } finally {
    store.close();
  }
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
  const builtin = (await storage.exists(BUILTIN_SUITES_DIR)) ? BUILTIN_SUITES_DIR : undefined;
  return runEvalSuiteWith(config, spec, {
    ...deps,
    storage,
    dataDir: ethosDir(),
    ...(builtin !== undefined ? { builtinSuitesDir: builtin } : {}),
    sandbox: async () => {
      const sandbox = new DockerSandbox();
      await sandbox.init();
      return sandbox;
    },
    createLoop: async (cfg, home, task) => {
      const result = await createEvalLoop(cfg, home, task);
      return { loop: result.loop, dispose: result.dispose };
    },
    checker: runChecker,
    now: Date.now,
    newRunId: randomUUID,
  });
}
