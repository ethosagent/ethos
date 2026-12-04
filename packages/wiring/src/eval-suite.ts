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
