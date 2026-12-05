import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Logger } from '@ethosagent/types';
import { afterAll, beforeAll } from 'vitest';
import { DockerCheckSandbox } from '../docker-sandbox';
import type { CheckRunPlan } from '../sandbox';

export async function dockerInfoOk(): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const c = spawn('docker', ['info'], { stdio: 'ignore' });
    c.on('close', (code) => resolve(code === 0));
    c.on('error', () => resolve(false));
  });
}

export function docker(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const c = spawn('docker', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    c.stdout.on('data', (d: Buffer) => {
      out += d.toString('utf-8');
    });
    c.on('close', () => resolve(out));
    c.on('error', () => resolve(''));
  });
}

export function sh(cwd: string, cmd: string): Promise<void> {
  return new Promise((resolve) => {
    const c = spawn('bash', ['-c', cmd], { cwd, stdio: 'ignore' });
    c.on('close', () => resolve());
  });
}

export const within = <T>(p: Promise<T>, ms: number): Promise<T | 'HUNG'> =>
  Promise.race([p, new Promise<'HUNG'>((r) => setTimeout(() => r('HUNG'), ms))]);

export const dockerAvailable = await dockerInfoOk();
export const image = process.env.ETHOS_TEST_DOCKER_IMAGE ?? '';

export const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
};

/** Shared state of the docker-gated suite: one sandbox, one scratch root, created and removed with the describe. */
export function createHarness() {
  const storage = new FsStorage();
  const root = join(tmpdir(), `ethos-d1-${randomBytes(6).toString('hex')}`);
  const stagingRoot = join(root, 'staging');
  const info = userInfo();
  const ethosHome = join(root, 'ethos-home');
  const sandbox = new DockerCheckSandbox({
    storage,
    stagingRoot,
    memoryMb: 256,
    diskMb: 0,
    uid: info.uid,
    gid: info.gid,
    logger,
    image,
    ethosHome,
  });
  /** junit cap of 1 MiB, so the oversize cases do not write 8 MiB reports. */
  const smallJunit = new DockerCheckSandbox({
    storage,
    stagingRoot,
    memoryMb: 256,
    diskMb: 0,
    uid: info.uid,
    gid: info.gid,
    logger,
    image,
    ethosHome,
    limits: { junitBytes: 1024 * 1024 },
  });
  const signal = new AbortController().signal;
  let seq = 0;
  const nextSeq = (): number => ++seq;

  async function workspace(files: Record<string, string>): Promise<string> {
    const dir = join(root, `ws-${nextSeq()}`);
    await storage.mkdir(dir);
    for (const [p, c] of Object.entries(files)) {
      const abs = join(dir, p);
      await storage.mkdir(join(abs, '..'));
      await storage.write(abs, c);
    }
    return dir;
  }

  const plan = (hostPath: string, over: Partial<CheckRunPlan> = {}): CheckRunPlan => ({
    goalId: `goal${nextSeq()}`,
    attemptN: 1,
    checkId: 'c1',
    image,
    run: 'true',
    timeoutSec: 60,
    network: 'none',
    env: {},
    workspace: { hostPath, mode: 'snapshot' },
    lockedFiles: [],
    wantJUnit: false,
    ...over,
  });

  beforeAll(async () => {
    await storage.mkdir(root);
    await storage.mkdir(ethosHome);
    await storage.write(join(root, 'HOST_SECRET.txt'), 'TOP-SECRET-HOST-FILE');
  });
  afterAll(async () => {
    await sh(root, 'chmod -R u+rwX . 2>/dev/null; true');
    await storage.remove(root, { recursive: true });
  });

  /** Names under stagingRoot that belong to this plan (the real naming is `<goal>-<n>-<check>-<rand>`). */
  async function stagingFor(p: CheckRunPlan): Promise<string[]> {
    if (!(await storage.exists(stagingRoot))) return [];
    return (await storage.list(stagingRoot)).filter((n) => n.startsWith(`${p.goalId}-`));
  }

  return {
    stagingFor,
    storage,
    root,
    stagingRoot,
    info,
    ethosHome,
    sandbox,
    smallJunit,
    signal,
    workspace,
    plan,
    nextSeq,
  };
}

export type Harness = ReturnType<typeof createHarness>;
