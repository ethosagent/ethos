// Pure `docker` argv builders of the check sandbox (decisions P19): container names, env validation and
// the `docker create` / `docker run` argument lists. No process is spawned here.
//
// Split out of docker-sandbox.ts to hold the source-size gate; behaviour is unchanged and docker-sandbox.ts
// re-exports every name that was public.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { buildDockerArgs, buildKeepAliveArgs, scratchTmpfsFor } from '@ethosagent/execution-docker';
import type { MountSpec } from '@ethosagent/types';
import type { CheckRunPlan } from './sandbox';
import { CHECK_ENV_DENY_RE, ENV_NAME_RE } from './spec';

const DEFAULT_HOME = '/home/sandbox';
/** Host env the docker CLI itself needs; nothing else of the runner's env reaches it. */
const CLI_BASE_ENV_RE = /^(PATH|HOME|XDG_RUNTIME_DIR|DOCKER_[A-Z0-9_]+)$/;

export function checkContainerName(
  plan: Pick<CheckRunPlan, 'goalId' | 'attemptN' | 'checkId'>,
  suffix: string = randomBytes(5).toString('hex'),
): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, '_');
  return `ethos-verify-${safe(plan.goalId).slice(0, 8)}-${plan.attemptN}-${safe(plan.checkId)}-${suffix}`;
}

export function relPathProblem(p: string): string | null {
  if (p.length === 0) return 'empty path';
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0') || /^[A-Za-z]:/.test(p)) {
    return 'path must be repo-relative with forward slashes';
  }
  if (p.split('/').some((s) => s === '..' || s === ''))
    return 'path must not contain ".." or empty segments';
  return null;
}

export function assertMountText(hostPath: string): void {
  if (!hostPath.startsWith('/') || /[:,\n\0]/.test(hostPath)) {
    throw new Error(`unsafe host path for a docker mount: ${JSON.stringify(hostPath)}`);
  }
}

/** Env names a check may declare. Enforced here and in spec.ts (same CHECK_ENV_DENY_RE). */
export function assertEnvNames(names: readonly string[]): void {
  for (const n of names) {
    if (!ENV_NAME_RE.test(n) || CHECK_ENV_DENY_RE.test(n)) {
      throw new Error(`${JSON.stringify(n)} is not an allowed environment variable name`);
    }
  }
}

/**
 * The docker CLI process's environment: a minimal base from the host (PATH, HOME, DOCKER_*,
 * XDG_RUNTIME_DIR) plus the declared check env. Declared names can never override base keys.
 */
export function cliEnv(declared: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && CLI_BASE_ENV_RE.test(k)) env[k] = v;
  }
  for (const [k, v] of Object.entries(declared)) {
    if (k in env)
      throw new Error(`${JSON.stringify(k)} is not an allowed environment variable name`);
    env[k] = v;
  }
  return env;
}

interface RunArgsInput {
  image: string;
  script: string;
  containerName: string;
  network: 'none' | 'bridge';
  mounts: MountSpec[];
  memoryMb: number;
  diskMb: number;
  uid: number;
  gid: number;
}

/** Pure: `docker run --rm` argv for a throwaway utility container. */
function dockerRunArgs(i: RunArgsInput): string[] {
  for (const m of i.mounts) assertMountText(m.hostPath);
  return buildDockerArgs({
    image: i.image,
    cmd: i.script,
    containerName: i.containerName,
    memoryMb: i.memoryMb,
    ...(i.diskMb > 0 ? { diskMb: i.diskMb } : {}),
    networkMode: i.network,
    uid: i.uid,
    gid: i.gid,
    stdin: false,
    env: { HOME: DEFAULT_HOME },
    mounts: i.mounts,
    tmpfs: scratchTmpfsFor(i.mounts),
  });
}

/** Pure: the utility container for manifest/diff/readFiles: no network, `/src` read-only, no secrets. */
export function buildUtilityArgs(i: {
  image: string;
  script: string;
  containerName: string;
  workspaceHostPath: string;
  memoryMb: number;
  diskMb: number;
  uid: number;
  gid: number;
}): string[] {
  return dockerRunArgs({
    image: i.image,
    script: i.script,
    containerName: i.containerName,
    network: 'none',
    mounts: [{ hostPath: i.workspaceHostPath, containerPath: '/src', mode: 'ro' }],
    memoryMb: i.memoryMb,
    diskMb: i.diskMb,
    uid: i.uid,
    gid: i.gid,
  });
}

/**
 * Pure: the `docker create` argv for one check container. PID 1 is an idle `sleep`; the prelude
 * and the check are `docker exec`s. Secrets are `-e NAME` only (value in the CLI's env).
 */
export function buildCheckCreateArgs(i: {
  plan: CheckRunPlan;
  stagingDir: string;
  containerName: string;
  memoryMb: number;
  diskMb: number;
  uid: number;
  gid: number;
}): string[] {
  const { plan } = i;
  const snapshot = plan.workspace.mode === 'snapshot';
  if (!snapshot && plan.lockedFiles.length > 0) {
    throw new Error('locked files cannot be restored into a readonly workspace');
  }
  assertEnvNames(Object.keys(plan.env));
  const mounts: MountSpec[] = [
    { hostPath: plan.workspace.hostPath, containerPath: '/src', mode: 'ro' },
  ];
  if (snapshot) {
    mounts.push({ hostPath: join(i.stagingDir, 'locked'), containerPath: '/locked', mode: 'ro' });
  }
  for (const m of mounts) assertMountText(m.hostPath);
  const keepAlive = buildKeepAliveArgs({
    image: plan.image,
    containerName: i.containerName,
    memoryMb: i.memoryMb,
    ...(i.diskMb > 0 ? { diskMb: i.diskMb } : {}),
    networkMode: plan.network,
    uid: i.uid,
    gid: i.gid,
    mounts,
    tmpfs: scratchTmpfsFor(mounts),
  });
  const n = keepAlive.length;
  if (
    keepAlive[0] !== 'run' ||
    keepAlive[1] !== '-d' ||
    keepAlive[n - 4] !== '--' ||
    keepAlive[n - 2] !== 'sleep'
  ) {
    throw new Error('unexpected docker args shape');
  }
  const flags = ['-e', `HOME=${DEFAULT_HOME}`, ...Object.keys(plan.env).flatMap((k) => ['-e', k])];
  return [
    'create',
    ...keepAlive.slice(2, n - 4),
    ...flags,
    '--',
    plan.image,
    'sleep',
    String(plan.timeoutSec + 120),
  ];
}
