import type { Storage } from '@ethosagent/types';
import { z } from 'zod';
import type { CheckerResult } from '../checkers';
import type { LoadedBank, LoadedTask } from '../suite/loader';
import { EvalTaskSchema, type SuiteManifest } from '../suite/schema';
import { type PublicDatasetDescriptor, SWEBENCH_VERIFIED } from './public-dataset';
import { FULL_SHA, promptFor } from './swebench-import';
import type { AttemptArtefact, PublicGradeSandbox, PublicSuiteAdapter } from './types';

/** Pinned SWE-bench harness release (see adapters/README.md). */
export const SWEBENCH_HARNESS_RELEASE = 'v5.0.1';
export const SWEBENCH_HARNESS_COMMIT = '87ab1f6ced28f75ba73ca899dc759b019310944a';
/** HF dataset the pinned revision lives in; the pin itself is `SWEBENCH_VERIFIED` (public-dataset.ts). */
export const SWEBENCH_VERIFIED_DATASET = SWEBENCH_VERIFIED.hfDataset;

export const SWEBENCH_ADAPTER_ID = SWEBENCH_VERIFIED.suiteId;

export const SWEBENCH_NO_RESULTS_DETAIL = 'swebench harness failed without results file';

/** v5.0.1 `RUN_EVALUATION_LOG_DIR` (see adapters/README.md). */
export const SWEBENCH_RUN_EVALUATION_LOG_DIR = 'logs/run_evaluation';

export const SWEBENCH_CONTAINER_WORKDIR = '/testbed';

const DATASET_BASENAME = 'dataset.json';

/**
 * Every imported task's budget. `maxCostUsd` is the per-task cap the sampler divides the run
 * budget by, so the effective monthly sample is `min(sample, floor(budgetUsd / 2))` (pinned
 * by `packages/wiring/src/__tests__/eval-schedule.test.ts`, 'the default config samples 50').
 */
export const SWEBENCH_TASK_BUDGET = { maxCostUsd: 2, maxToolCalls: 120 } as const;

const DEFAULT_DIGEST =
  'ghcr.io/ethos/eval-swebench-default@sha256:0000000000000000000000000000000000000000000000000000000000000000';

const SwebenchInstanceSchema = z
  .object({
    instance_id: z.string().min(1),
    image: z.string().min(1),
    problem_statement: z.string().min(1),
    difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
    /** The instance's base commit; absent in an import made before it was carried (I4). */
    base_commit: z.string().regex(FULL_SHA).optional(),
  })
  .strict();

const DatasetSchema = z.array(SwebenchInstanceSchema);

const RunReportSchema = z.object({
  resolved_ids: z.array(z.string()).default([]),
  unresolved_ids: z.array(z.string()).default([]),
  error_ids: z.array(z.string()).default([]),
  infra_failure_ids: z.array(z.string()).default([]),
  completed_ids: z.array(z.string()).default([]),
  /** v5.0.1 drops an empty prediction before grading and lists it only here (reporting.py). */
  empty_patch_ids: z.array(z.string()).default([]),
  failure_reasons: z.record(z.string(), z.string()).optional(),
  schema_version: z.number().optional(),
  total_instances: z.number().optional(),
  submitted_instances: z.number().optional(),
  completed_instances: z.number().optional(),
  resolved_instances: z.number().optional(),
  unresolved_instances: z.number().optional(),
  error_instances: z.number().optional(),
  infra_failure_instances: z.number().optional(),
  ambiguous_failure_instances: z.number().optional(),
  empty_patch_instances: z.number().optional(),
});

export type SwebenchPrediction = {
  instance_id: string;
  model_name_or_path: string;
  model_patch: string;
};

export type SwebenchGradeExec = (args: string[]) => Promise<{ exitCode: number; stdout: string }>;

export type SwebenchRunReport = z.infer<typeof RunReportSchema>;

function joinPath(...parts: string[]): string {
  return parts.filter((p) => p.length > 0).join('/');
}

function taskIdForInstance(prefix: string, instanceId: string): string {
  return `${prefix}${instanceId}`;
}

function instanceIdFromTaskId(prefix: string, taskId: string): string | null {
  if (!taskId.startsWith(prefix)) {
    return null;
  }
  const rest = taskId.slice(prefix.length);
  return rest.length > 0 ? rest : null;
}

/** JSONL prediction line shape from an agent workspace diff (no live git). */
export function buildSwebenchPrediction(
  instanceId: string,
  modelNameOrPath: string,
  workspacePatch: string,
): SwebenchPrediction {
  return {
    instance_id: instanceId,
    model_name_or_path: modelNameOrPath,
    model_patch: workspacePatch,
  };
}

export function formatPredictionsJsonl(predictions: SwebenchPrediction[]): string {
  return predictions.map((p) => JSON.stringify(p)).join('\n');
}

export function parseSwebenchRunReport(raw: string): SwebenchRunReport | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = RunReportSchema.safeParse(json);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

export function checkerResultsFromRunReport(
  report: SwebenchRunReport,
  instanceIds: readonly string[],
): Map<string, CheckerResult> {
  const resolved = new Set(report.resolved_ids);
  const unresolved = new Set(report.unresolved_ids);
  const errors = new Set(report.error_ids);
  const infra = new Set(report.infra_failure_ids);
  const empty = new Set(report.empty_patch_ids);
  const out = new Map<string, CheckerResult>();

  for (const instanceId of instanceIds) {
    if (resolved.has(instanceId)) {
      out.set(instanceId, {
        pass: true,
        score: 1,
        detail: 'resolved',
        graderCostUsd: 0,
        infra: false,
      });
      continue;
    }
    const isInfra = infra.has(instanceId);
    if (unresolved.has(instanceId)) {
      out.set(instanceId, {
        pass: false,
        score: 0,
        detail: isInfra ? 'unresolved (infra_failure_ids)' : 'unresolved',
        graderCostUsd: 0,
        infra: isInfra,
      });
      continue;
    }
    if (errors.has(instanceId)) {
      out.set(instanceId, {
        pass: false,
        score: 0,
        detail: 'error_ids',
        graderCostUsd: 0,
        infra: isInfra,
      });
      continue;
    }
    if (empty.has(instanceId)) {
      // Plan 02b D8: an empty patch is the agent's fail; the harness never runs it.
      out.set(instanceId, {
        pass: false,
        score: 0,
        detail: 'empty patch',
        graderCostUsd: 0,
        infra: false,
      });
      continue;
    }
    out.set(instanceId, {
      pass: false,
      score: 0,
      detail: 'not in run report',
      graderCostUsd: 0,
      // The harness never graded it: a harness gap, not the agent's fail.
      infra: true,
    });
  }
  return out;
}

function infraFailureForAll(
  instanceIds: readonly string[],
  detail: string,
): Map<string, CheckerResult> {
  const out = new Map<string, CheckerResult>();
  for (const id of instanceIds) {
    out.set(id, {
      pass: false,
      score: 0,
      detail,
      graderCostUsd: 0,
      infra: true,
    });
  }
  return out;
}

function gradedFailureForAll(
  instanceIds: readonly string[],
  detail: string,
): Map<string, CheckerResult> {
  const out = new Map<string, CheckerResult>();
  for (const id of instanceIds) {
    out.set(id, {
      pass: false,
      score: 0,
      detail,
      graderCostUsd: 0,
      infra: false,
    });
  }
  return out;
}

export type GradeSwebenchOpts = {
  exec: SwebenchGradeExec;
  maxWorkers: number;
  runId: string;
  datasetName: string;
  predictionsPath: string;
  resultsPath: string;
  writePredictions: (predictionsPath: string, jsonl: string) => Promise<void>;
  readResults: () => Promise<string | null>;
  modelNameOrPath: string;
  patchesByInstanceId: Map<string, string>;
  attempts: AttemptArtefact[];
  /** Task id prefix of the dataset being graded; defaults to Verified's. */
  taskIdPrefix?: string;
};

export function swebenchPerInstanceLogDir(
  runId: string,
  modelNameOrPath: string,
  instanceId: string,
): string {
  const modelDir = modelNameOrPath.replace(/\//g, '__');
  return joinPath(SWEBENCH_RUN_EVALUATION_LOG_DIR, runId, modelDir, instanceId);
}

/** Typed docker operations for workspace seeding (wiring binds `DockerSandbox`'s methods). */
export interface SwebenchWorkspaceDocker {
  createContainer(
    name: string,
    image: string,
    opts?: { timeoutMs?: number },
  ): Promise<{ exitCode: number; stdout: string }>;
  /** `allowedRoot`: the sandbox refuses a `hostDest` outside it (`DockerSandbox.cpOut`). */
  cpOut(
    container: string,
    srcPath: string,
    hostDest: string,
    allowedRoot: string,
  ): Promise<{ exitCode: number; stdout: string }>;
  removeContainer(container: string): Promise<{ exitCode: number; stdout: string }>;
}

/**
 * `docker create` pulls the instance image on its first use, which can take minutes; the
 * sandbox's 120 s CLI default is too short for that (pinned by `swebench-grade-edges.test.ts`).
 */
export const SWEBENCH_FIRST_PULL_TIMEOUT_MS = 15 * 60_000;

export type ExtractSwebenchWorkspaceOpts = {
  docker: SwebenchWorkspaceDocker;
  image: string;
  containerName: string;
  workspaceDir: string;
  /** The directory `workspaceDir` must resolve inside (the run dir); passed to `cpOut`. */
  allowedRoot: string;
};

/**
 * Seed attempt workspace from an instance image via `docker create` + `docker cp` (injected typed docker operations).
 * The container is always `docker rm -f`'d afterwards, including when `cp` fails or throws
 * (pinned by `swebench-adapter.test.ts`); removal never masks the cp outcome, and its exit code is
 * returned as `rmExitCode` (-1 when the exec threw) so a leaked container is visible to the caller.
 */
export async function extractSwebenchWorkspaceFromImage(
  opts: ExtractSwebenchWorkspaceOpts,
): Promise<{
  createExitCode: number;
  cpExitCode: number;
  rmExitCode: number;
  containerIdStdout: string;
}> {
  const create = await opts.docker.createContainer(opts.containerName, opts.image, {
    timeoutMs: SWEBENCH_FIRST_PULL_TIMEOUT_MS,
  });
  const containerRef = create.stdout.trim().length > 0 ? create.stdout.trim() : opts.containerName;
  let cp: { exitCode: number; stdout: string };
  try {
    cp = await opts.docker.cpOut(
      containerRef,
      `${SWEBENCH_CONTAINER_WORKDIR}/.`,
      opts.workspaceDir,
      opts.allowedRoot,
    );
  } catch (err) {
    await removeContainer(opts.docker, containerRef);
    throw err;
  }
  const rmExitCode = await removeContainer(opts.docker, containerRef);
  return {
    createExitCode: create.exitCode,
    cpExitCode: cp.exitCode,
    rmExitCode,
    containerIdStdout: create.stdout,
  };
}

async function removeContainer(
  docker: SwebenchWorkspaceDocker,
  containerRef: string,
): Promise<number> {
  const rm = await docker.removeContainer(containerRef).catch(() => ({ exitCode: -1 }));
  return rm.exitCode;
}

/**
 * The largest patch kept (final review S4). The container pipes the diff through
 * `head -c cap+1`, so the host never buffers more than one byte over the cap; a patch over
 * it is the agent's fail, `patch too large`. Pinned by `swebench-grade-edges.test.ts`.
 */
export const SWEBENCH_MAX_PATCH_BYTES = 16 * 1024 * 1024;

/**
 * The patch script (plan 02b D8, review I4): the worktree against the instance's base commit
 * (`$ETHOS_BASE_REV`), so changes the agent committed are in the patch too, then each
 * untracked, non-ignored file as a new-file diff. `git diff --no-index` exits 1 when the files
 * differ, which is the expected case. External diff, textconv, fsmonitor and a global
 * attributes file are switched off.
 *
 * Limitation: the agent controls the repo, and git has no switch to ignore in-tree
 * `.gitattributes` or the repo's `.git/config`, so a `filter.<driver>.clean`/`process` set up
 * there runs during `git diff`. What bounds that code is the container, not git: the workspace
 * mount is read-only, `--network none`, `--cap-drop ALL` and `no-new-privileges`, in the same
 * instance image the agent already ran its own code in. Pinned by `swebench-adapter.test.ts`
 * ('mounts the workspace ro at /testbed…': ro mount, network none, digest) and
 * sandbox-docker `__tests__/mounts.test.ts` ('snapshots default hardening flags…': cap-drop).
 *
 * Limitation: the script reads only the worktree and HEAD's history, not `refs/stash`, so
 * changes the agent set aside with `git stash` are not in the patch and are graded as absent.
 * No code detects it.
 */
const COLLECT_PATCH_SCRIPT = [
  'set -euo pipefail',
  `g() { git -c safe.directory='*' -c core.fsmonitor=false -c core.attributesFile=/dev/null -C ${SWEBENCH_CONTAINER_WORKDIR} "$@"; }`,
  'collect() {',
  '  g diff --no-ext-diff --no-textconv --binary "$ETHOS_BASE_REV"',
  "  g ls-files --others --exclude-standard -z | while IFS= read -r -d '' f; do",
  '    g diff --no-ext-diff --no-textconv --no-index --binary /dev/null "$f" || [ $? -eq 1 ]',
  '  done',
  '}',
  `collect | head -c ${SWEBENCH_MAX_PATCH_BYTES + 1}`,
].join('\n');

const COLLECT_TIMEOUT_MS = 300_000;
const COLLECT_MEMORY_MB = 1024;

/**
 * Collect an attempt's prediction patch (plan 02b D8) in the instance image:
 * the workspace is mounted read-only at `/testbed`, so collecting can never
 * write it, and `GIT_OPTIONAL_LOCKS=0` keeps git from refreshing the index.
 * Every read goes through git in the container, never the host, so a symlink
 * the agent left pointing outside the workspace is diffed as a link. An empty
 * patch is a valid prediction (the harness lists it in `empty_patch_ids`, graded a fail by
 * `checkerResultsFromRunReport`); a patch over `SWEBENCH_MAX_PATCH_BYTES` is a fail; a failed
 * git run is infra. Pinned by `swebench-adapter.test.ts` and `swebench-grade-edges.test.ts`.
 */
export async function collectSwebenchPatch(opts: {
  sandbox: Pick<PublicGradeSandbox, 'run'>;
  image: string;
  workspaceDir: string;
  /** The instance's `base_commit`; absent (an older import) → HEAD, with a note. */
  baseCommit?: string;
  signal?: AbortSignal;
}): Promise<{ artefact: string; note?: string } | CheckerResult> {
  if (opts.baseCommit !== undefined && !FULL_SHA.test(opts.baseCommit)) {
    return {
      pass: false,
      score: 0,
      detail: `base commit ${JSON.stringify(opts.baseCommit)} is not a full sha; re-import the suite`,
      graderCostUsd: 0,
      infra: true,
    };
  }
  const r = await opts.sandbox.run(opts.image, ['bash', '-c', COLLECT_PATCH_SCRIPT], {
    mounts: [
      { hostPath: opts.workspaceDir, containerPath: SWEBENCH_CONTAINER_WORKDIR, mode: 'ro' },
    ],
    workdir: SWEBENCH_CONTAINER_WORKDIR,
    env: ['GIT_OPTIONAL_LOCKS=0', `ETHOS_BASE_REV=${opts.baseCommit ?? 'HEAD'}`],
    networkMode: 'none',
    requireDigest: true,
    memoryMb: COLLECT_MEMORY_MB,
    timeoutMs: COLLECT_TIMEOUT_MS,
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  // Before the exit code: an over-cap diff makes `head` close the pipe, so git exits SIGPIPE.
  if (Buffer.byteLength(r.stdout, 'utf8') > SWEBENCH_MAX_PATCH_BYTES) {
    return { pass: false, score: 0, detail: 'patch too large', graderCostUsd: 0, infra: false };
  }
  if (r.exitCode !== 0) {
    return {
      pass: false,
      score: 0,
      detail: `patch collection exited ${r.exitCode}: ${r.stderr.trim().slice(0, 500)}`,
      graderCostUsd: 0,
      infra: true,
    };
  }
  return opts.baseCommit !== undefined
    ? { artefact: r.stdout }
    : {
        artefact: r.stdout,
        note: 'no base_commit in the import, so diffed against HEAD; re-import to pin it',
      };
}

export async function gradeSwebenchWithExec(
  opts: GradeSwebenchOpts,
): Promise<Map<string, CheckerResult>> {
  const prefix = opts.taskIdPrefix ?? SWEBENCH_VERIFIED.taskIdPrefix;
  const instanceIds = opts.attempts
    .map((a) => instanceIdFromTaskId(prefix, a.taskId))
    .filter((id): id is string => id !== null);

  const predictions: SwebenchPrediction[] = [];
  for (const instanceId of instanceIds) {
    const patch = opts.patchesByInstanceId.get(instanceId) ?? '';
    predictions.push(buildSwebenchPrediction(instanceId, opts.modelNameOrPath, patch));
  }

  await opts.writePredictions(opts.predictionsPath, formatPredictionsJsonl(predictions));

  const args = [
    '-m',
    'swebench.harness.run_evaluation',
    '--dataset_name',
    opts.datasetName,
    '--predictions_path',
    opts.predictionsPath,
    '--run_id',
    opts.runId,
    '--max_workers',
    String(opts.maxWorkers),
  ];

  const harness = await opts.exec(['python', ...args]);
  const raw = await opts.readResults();
  if (raw === null || raw.trim().length === 0) {
    return infraFailureForAll(instanceIds, SWEBENCH_NO_RESULTS_DETAIL);
  }
  // A harness that exited non-zero may have written a partial report; none of
  // its verdicts are trusted, so the whole batch is infra (retried, unscored).
  if (harness.exitCode !== 0) {
    return infraFailureForAll(instanceIds, `swebench harness exited ${harness.exitCode}`);
  }

  const report = parseSwebenchRunReport(raw);
  if (report === null) {
    return gradedFailureForAll(instanceIds, 'swebench run report parse failed');
  }

  return checkerResultsFromRunReport(report, instanceIds);
}

function buildSuiteManifest(descriptor: PublicDatasetDescriptor, revision: string): SuiteManifest {
  return {
    id: descriptor.suiteId,
    personality: descriptor.personality,
    version: revision,
    categories: [descriptor.category],
    network: 'none',
    defaults: {
      timeoutSec: 1800,
      image: DEFAULT_DIGEST,
      budget: { ...SWEBENCH_TASK_BUDGET },
    },
    executableFloor: 1,
    executableFloorReason: 'SWE-bench tasks use checker.kind external (harness grading only)',
  };
}

function buildTaskManifest(
  descriptor: PublicDatasetDescriptor,
  instance: z.infer<typeof SwebenchInstanceSchema>,
): z.infer<typeof EvalTaskSchema> | null {
  const id = taskIdForInstance(descriptor.taskIdPrefix, instance.instance_id);
  const candidate = {
    schemaVersion: 1 as const,
    id,
    personality: descriptor.personality,
    category: descriptor.category,
    difficulty: instance.difficulty ?? ('hard' as const),
    input: { prompt: promptFor(instance.problem_statement) },
    env: {
      image: instance.image,
      network: 'none' as const,
      memoryMb: 8192,
      cpu: 4,
      timeoutSec: 1800,
    },
    checker: { kind: 'external' as const },
    budget: { ...SWEBENCH_TASK_BUDGET },
    source: { kind: 'public' as const },
  };
  const parsed = EvalTaskSchema.safeParse(candidate);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

export async function materializeSwebenchVerified(
  storage: Storage,
  cacheDir: string,
  revision: string,
  opts: { limit?: number; descriptor?: PublicDatasetDescriptor },
): Promise<LoadedBank> {
  const descriptor = opts.descriptor ?? SWEBENCH_VERIFIED;
  const datasetPath = joinPath(cacheDir, DATASET_BASENAME);
  const raw = await storage.read(datasetPath);
  const errors: LoadedBank['errors'] = [];
  if (raw === null) {
    errors.push({
      file: datasetPath,
      path: '(root)',
      message: `missing ${DATASET_BASENAME} in cache (import fetches once into cacheDir)`,
    });
    return { suites: [], errors };
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    errors.push({
      file: datasetPath,
      path: '(root)',
      message: err instanceof Error ? err.message : String(err),
    });
    return { suites: [], errors };
  }

  const parsed = DatasetSchema.safeParse(json);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      errors.push({
        file: datasetPath,
        path: issue.path.map(String).join('.') || '(root)',
        message: issue.message,
      });
    }
    return { suites: [], errors };
  }

  let instances = parsed.data;
  if (opts.limit !== undefined && opts.limit >= 0) {
    instances = instances.slice(0, opts.limit);
  }

  const manifest = buildSuiteManifest(descriptor, revision);
  const tasks: LoadedTask[] = [];

  for (const instance of instances) {
    const evalTask = buildTaskManifest(descriptor, instance);
    if (evalTask === null) {
      errors.push({
        file: datasetPath,
        path: instance.instance_id,
        message: 'failed to build EvalTask for instance',
      });
      continue;
    }
    tasks.push({
      ...(instance.base_commit !== undefined
        ? { publicMeta: { baseCommit: instance.base_commit } }
        : {}),
      manifest: evalTask,
      dir: joinPath(cacheDir, 'tasks', instance.instance_id),
      split: 'heldout',
      hasChecker: true,
      hasSolution: false,
      taskYaml: '',
    });
  }

  return {
    suites: [{ manifest, tasks }],
    errors,
  };
}

export const swebenchVerifiedAdapter: PublicSuiteAdapter = {
  id: SWEBENCH_ADAPTER_ID,
  revision: SWEBENCH_VERIFIED.revision,
  materialize(storage, cacheDir, opts) {
    return materializeSwebenchVerified(storage, cacheDir, SWEBENCH_VERIFIED.revision, opts);
  },
};
