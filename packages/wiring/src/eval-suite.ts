// D5 — per-attempt eval home and loop assembly (`createEvalLoop`).
// Pinned by `packages/wiring/src/__tests__/eval-home.test.ts`.

import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import type { LoadedTask } from '@ethosagent/eval-harness';
import type { Logger, Storage } from '@ethosagent/types';
import { type CreateAgentLoopResult, createAgentLoop, type WiringConfig } from './index';

/** Latest assembly duration in ms (tests and operators may read; not asserted). */
export let lastEvalLoopAssemblyMs: number | undefined;

const SNAPSHOT_FILES = new Set(['SOUL.md', 'toolset.yaml', 'config.yaml']);

export interface EvalHome {
  root: string;
  workspace: string;
  personalityHash: string;
  /** Set by `createEvalLoop` when memory is forced to markdown for isolation. */
  memoryFingerprint?: string;
  /** Optional logger for assembly timing (tests inject this on the home). */
  logger?: Logger;
  /** When true, skips Docker init (faster tests; docker-image pin sets false). */
  disableDocker?: boolean;
  dispose(): Promise<void>;
}

export type PersonalitySnapshot = { files: Map<string, string>; hash: string };

function relPath(dataDir: string, abs: string): string {
  return relative(dataDir, abs).split(/[/\\]/).join('/');
}

function hashSnapshot(files: Map<string, string>): string {
  const digest = createHash('sha256');
  for (const path of [...files.keys()].sort()) {
    digest.update(path);
    digest.update(files.get(path) ?? '');
  }
  return digest.digest('hex');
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
    const content = await storage.read(abs);
    if (content === null) continue;
    files.set(relPath(dataDir, abs), content);
  }
}

async function writePath(storage: Storage, path: string, content: string): Promise<void> {
  await storage.mkdir(dirname(path), { recursive: true });
  await storage.write(path, content);
}

async function copyTree(storage: Storage, srcDir: string, destDir: string): Promise<void> {
  if (!(await storage.exists(srcDir))) return;
  await storage.mkdir(destDir, { recursive: true });
  for (const entry of await storage.listEntries(srcDir)) {
    const src = join(srcDir, entry.name);
    const dest = join(destDir, entry.name);
    if (entry.isDir) {
      await copyTree(storage, src, dest);
    } else {
      const content = await storage.read(src);
      if (content !== null) {
        await writePath(storage, dest, content);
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

export async function snapshotPersonality(
  storage: Storage,
  dataDir: string,
  personalityId: string,
): Promise<PersonalitySnapshot> {
  const files = new Map<string, string>();
  const personalityDir = join(dataDir, 'personalities', personalityId);
  if (!(await storage.exists(personalityDir))) {
    throw new Error(`Personality ${personalityId} is not installed under ${personalityDir}`);
  }
  for (const name of SNAPSHOT_FILES) {
    const abs = join(personalityDir, name);
    const content = await storage.read(abs);
    if (content !== null) {
      files.set(relPath(dataDir, abs), content);
    }
  }
  const personalitySkills = join(personalityDir, 'skills');
  await collectTree(storage, personalitySkills, dataDir, files);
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
    await writePath(storage, join(root, ...rel.split('/')), content);
  }

  await copyTree(storage, fixtureDir, workspace);

  for (const seedFile of seedMemory) {
    const seeded = await storage.read(join(fixtureDir, seedFile));
    if (seeded === null) {
      throw new Error(`seedMemory file ${seedFile} is missing under ${fixtureDir}`);
    }
    await writePath(storage, join(root, 'personalities', personalityId, seedFile), seeded);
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

export async function createEvalLoop(
  config: WiringConfig,
  home: EvalHome,
  task: LoadedTask,
): Promise<CreateAgentLoopResult> {
  const started = performance.now();
  const forced = 'markdown' as const;
  if (config.memory === 'vault') {
    home.memoryFingerprint = 'memory:markdown(forced-from-vault)';
  } else {
    home.memoryFingerprint = `memory:${forced}`;
  }

  const evalConfig: WiringConfig = {
    ...config,
    memory: forced,
    memoryVault: undefined,
    personality: task.manifest.personality,
    execution: {
      ...config.execution,
      docker: {
        ...config.execution?.docker,
        image: task.manifest.env.image,
      },
    },
  };

  const result = await createAgentLoop(evalConfig, {
    dataDir: home.root,
    workingDir: home.workspace,
    disablePostTurnLearning: true,
    oneShot: true,
    profile: 'cli',
    logger: home.logger,
    disableDocker: home.disableDocker ?? false,
  });

  const ms = performance.now() - started;
  lastEvalLoopAssemblyMs = ms;
  home.logger?.info(`createEvalLoop: assembly ${ms.toFixed(1)}ms`);
  return result;
}
