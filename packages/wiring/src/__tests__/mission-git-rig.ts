// A real-git rig for the host-git tests (mission-seed.test.ts, mission-git-host-e2e.test.ts): a real
// bare "granted" repo, a state dir for the staging repo, a REAL `createHostGitExec` over them, and a
// fake box that runs `sh -c` in a tmpdir with `/workspace/repo` mapped to a box repo directory.
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecChunk } from '@ethosagent/types';
import { FIXED_DOCKER_PATH, MISSION_REPO_DIR, whichOnPath } from '../mission-docker-host';
import { createHostGitExec, type HostGit } from '../mission-host-git';

export const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

export interface BoxCall {
  key: string;
  cmd: string;
  cwd: string | undefined;
}

export interface GitRig {
  root: string;
  /** The granted bare repo (host path). */
  bare: string;
  /** The box's `/workspace/repo`. */
  boxRepo: string;
  stateDir: string;
  /** The verify root (`<root>/cache/mission-verify`): outside `stateDir`. */
  verifyRoot: string;
  host: HostGit;
  /** Every in-box exec, with `/workspace/repo` already mapped to `boxRepo`. */
  boxCalls: BoxCall[];
  boxes: { managerFor: () => Promise<never> };
  /** A manager-less variant: `managerFor` answers `null`. */
  noBox: { managerFor: () => Promise<null> };
  stagingDirOf(missionId: string): string;
  dispose(): void;
}

/** Writes an executable hook into the bare repo. */
export function installHook(bare: string, name: string, body: string): void {
  const file = join(bare, 'hooks', name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

export function gitRig(opts: { remote?: string | undefined; bareMain?: boolean } = {}): GitRig {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ethos-host-git-')));
  const bare = join(root, 'granted.git');
  const boxRepo = join(root, 'box-repo');
  const stateDir = join(root, 'state');
  // Outside the state dir, like the production cache root (H1); never the real ~/Library/Caches.
  const verifyRoot = join(root, 'cache', 'mission-verify');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(root, 'home'), { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  if (opts.bareMain === true) {
    const seed = join(root, 'seed');
    mkdirSync(seed);
    git(seed, 'init', '-q', '-b', 'main');
    writeFileSync(join(seed, 'README.md'), 'seed');
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'seed');
    git(seed, 'push', '-q', bare, 'main');
  }
  const stagingDirOf = (id: string) => join(stateDir, 'missions', id, 'push-staging.git');
  const bin = whichOnPath('git', FIXED_DOCKER_PATH);
  if (bin === null) throw new Error('git not found on the fixed PATH');
  const host = createHostGitExec({
    bin,
    path: FIXED_DOCKER_PATH,
    home: join(root, 'home'),
    remoteOf: async () => ('remote' in opts ? opts.remote : bare),
    stagingDirOf,
    verifyRoot,
  });
  const boxCalls: BoxCall[] = [];
  const map = (s: string) => s.replaceAll(MISSION_REPO_DIR, boxRepo);
  const manager = {
    capabilities: { stdin: true },
    async exec(key: string, cmd: string, o: { cwd?: string; stdin?: string }) {
      const cwd = o.cwd === undefined ? undefined : map(o.cwd);
      boxCalls.push({ key, cmd: map(cmd), cwd });
      mkdirSync(boxRepo, { recursive: true });
      const child = spawn('/bin/sh', ['-c', map(cmd)], {
        cwd: cwd ?? root,
        env: GIT_ENV,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out: ExecChunk[] = [];
      child.stdout.on('data', (b: Buffer) => out.push({ stream: 'stdout', data: b.toString() }));
      child.stderr.on('data', (b: Buffer) => out.push({ stream: 'stderr', data: b.toString() }));
      child.stdin.on('error', () => undefined);
      child.stdin.end(o.stdin ?? '');
      const code = await new Promise<number>((r) => child.on('close', (c) => r(c ?? 1)));
      async function* chunks(): AsyncIterable<ExecChunk> {
        yield* out;
        yield { stream: 'exit', code };
      }
      return { chunks: chunks() };
    },
  };
  return {
    root,
    bare,
    boxRepo,
    stateDir,
    verifyRoot,
    host,
    boxCalls,
    boxes: { managerFor: async () => manager as never },
    noBox: { managerFor: async () => null },
    stagingDirOf,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
