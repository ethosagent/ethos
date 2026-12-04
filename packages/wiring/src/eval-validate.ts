// D4 validity gate composition (plan 02, B3): `ethos eval validate --docker`
// reaches the runner-backed `CheckerRunner` through here (ARCHITECTURE.md Law 5).

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CheckerRunner, createRunnerBackedCheckerRunner } from '@ethosagent/eval-harness';
import { DockerSandbox } from '@ethosagent/sandbox-docker';
import { FsStorage } from '@ethosagent/storage-fs';

export type ValidityCheckerSandbox = Pick<DockerSandbox, 'run' | 'isAvailable'>;

export interface ValidityChecker {
  runner: CheckerRunner;
  /** The checker sandbox; `isAvailable()` false means Docker is down and the gate cannot run. */
  sandbox: ValidityCheckerSandbox;
  /** Removes the temp root (each task's workspace is already removed after its run). */
  dispose(): Promise<void>;
}

export interface CreateValidityCheckerOptions {
  /** Defaults to a `DockerSandbox` probed with `docker info`. */
  sandbox?: ValidityCheckerSandbox;
  /** Defaults to a fresh dir under the OS temp dir: gate workspaces hold bank files, never `~/.ethos` data. */
  tempRoot?: string;
}

/**
 * The D4 gate's checker runner over an `FsStorage` (the storage the CLI loads
 * the repo bank with), grading exactly as `SuiteRunner` does
 * (`createRunnerBackedCheckerRunner`, extensions/eval-harness/src/suite/validity-runner.ts).
 */
export async function createValidityCheckerRunner(
  opts: CreateValidityCheckerOptions = {},
): Promise<ValidityChecker> {
  let sandbox = opts.sandbox;
  if (sandbox === undefined) {
    const docker = new DockerSandbox();
    await docker.init();
    sandbox = docker;
  }
  const storage = new FsStorage();
  const tempRoot = opts.tempRoot ?? join(tmpdir(), `ethos-eval-validate-${randomUUID()}`);
  return {
    runner: createRunnerBackedCheckerRunner({ storage, sandbox, tempRoot }),
    sandbox,
    async dispose() {
      if (await storage.exists(tempRoot)) {
        await storage.remove(tempRoot, { recursive: true });
      }
    },
  };
}
