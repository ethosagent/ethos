// Host stand-in for the checker container (plan D6), used when Docker is not
// available. It reproduces the runner's layout rather than inventing one:
//   - the workspace is a copy of fixture/ (plus solution/ for the pass case),
//     made read-only, and is the working directory (checkerRunOptions sets
//     workdir /workspace, extensions/eval-harness/src/checkers/sandbox-run.ts);
//   - the task's root checker/ is a separate read-only directory (the /checker
//     mount), never a folder inside the workspace;
//   - the checker is run by eval-harness `runChecker`, so the command line goes
//     through the real `containerCommandLine` and files probes through the real
//     `parseChecks`.
// Only argv strings are rewritten (/workspace and /checker to the host dirs);
// checker scripts must therefore locate the workspace by cwd and their own
// files by their own path, never by a hardcoded absolute path.
// Limitation: host tools stand in for the image's (macOS /bin/sh is bash in
// POSIX mode, Debian's is dash), and the image digest is not pulled.
import { spawn, spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CheckerContext,
  type CheckerResult,
  type LoadedBank,
  type LoadedTask,
  loadSuite,
  runChecker,
} from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';

export const SUITES_ROOT = join(import.meta.dirname, '..', '..', '..', '..', 'evals', 'suites');

export function loadBankSuite(id: string): Promise<LoadedBank> {
  return loadSuite({ kind: 'dir', root: SUITES_ROOT, storage: new FsStorage() }, id, {
    split: 'all',
  });
}

export function slugOf(task: LoadedTask): string {
  return task.dir.slice(task.dir.lastIndexOf('/') + 1);
}

type Sandbox = CheckerContext['sandbox'];
type RunOpts = NonNullable<Parameters<Sandbox['run']>[2]>;

const CONTAINER_PATH = /(?<![\w./-])\/(workspace|checker)(?=\/|$|[\s'"])/g;

function rewriteArg(arg: string, hostOf: Map<string, string>): string {
  return arg.replace(CONTAINER_PATH, (whole, name: string) => hostOf.get(`/${name}`) ?? whole);
}

export function hostCheckerSandbox(home: string): Sandbox {
  return {
    isAvailable: () => true,
    run: (_image: string, cmd: string[], opts: RunOpts = {}) => {
      const hostOf = new Map<string, string>();
      for (const m of opts.mounts ?? []) hostOf.set(m.containerPath, m.hostPath);
      const cwd = opts.workdir === undefined ? undefined : hostOf.get(opts.workdir);
      const [bin, ...args] = cmd.map((a) => rewriteArg(a, hostOf));
      return new Promise((resolve) => {
        const child = spawn(bin ?? 'false', args, {
          cwd,
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8' },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf8');
        });
        const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 30_000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ stdout, stderr, exitCode: code ?? 1 });
        });
      });
    },
  };
}

async function setWritable(dir: string, writable: boolean): Promise<void> {
  const walk = async (p: string): Promise<void> => {
    const st = await stat(p);
    if (st.isDirectory()) {
      if (writable) await chmod(p, st.mode | 0o200);
      for (const name of await readdir(p)) await walk(join(p, name));
      if (!writable) await chmod(p, st.mode & ~0o222);
    } else {
      await chmod(p, writable ? st.mode | 0o200 : st.mode & ~0o222);
    }
  };
  await walk(dir);
}

async function copyIfPresent(src: string, dest: string): Promise<void> {
  try {
    await stat(src);
  } catch {
    return;
  }
  await cp(src, dest, { recursive: true });
}

export interface HostRunOptions {
  /** The task's solution/ is the whole post-task tree (e.g. a deletion), not an overlay. */
  solutionReplacesFixture?: boolean;
  /** Edits the workspace before it is sealed read-only: stands in for an agent. */
  agent?: (workspace: string) => Promise<void>;
}

/** Run a task's checker against fixture/ (mode fixture) or fixture/ + solution/ (mode solution). */
export async function runTaskCheckerOnHost(
  task: LoadedTask,
  mode: 'fixture' | 'solution',
  opts: HostRunOptions = {},
): Promise<CheckerResult> {
  const root = await mkdtemp(join(tmpdir(), 'eval-bank-host-'));
  const workspace = join(root, 'ws');
  const checker = join(root, 'chk');
  const home = join(root, 'home');
  try {
    await mkdir(workspace);
    await mkdir(checker);
    await mkdir(home);
    if (mode === 'fixture' || opts.solutionReplacesFixture !== true) {
      await copyIfPresent(join(task.dir, 'fixture'), workspace);
    }
    if (mode === 'solution') await copyIfPresent(join(task.dir, 'solution'), workspace);
    await opts.agent?.(workspace);
    await copyIfPresent(join(task.dir, 'checker'), checker);
    await setWritable(workspace, false);
    await setWritable(checker, false);
    return await runChecker(task.manifest.checker, {
      workspaceDir: workspace,
      checkerDir: checker,
      finalText: '',
      toolCalls: [],
      sandbox: hostCheckerSandbox(home),
      agentModel: 'host-sim',
      image: task.manifest.env.image,
      signal: AbortSignal.timeout(120_000),
    });
  } finally {
    await setWritable(root, true);
    await rm(root, { recursive: true, force: true });
  }
}

/** True when every host tool the bank's checkers call is on PATH. */
export function hostToolsAvailable(tools: readonly string[]): boolean {
  return tools.every(
    (t) => spawnSync('sh', ['-c', 'command -v "$1"', 'sh', t], { stdio: 'ignore' }).status === 0,
  );
}
