// Every docker argv this provider runs, built as an array from validated parts. Nothing here
// touches a shell, and nothing interpolates a caller string into a command: a caller string is
// always its own argv word (or, for the file write, a positional parameter of a fixed script).
// Pinned by `__tests__/provider.test.ts` (exact argv) and `__tests__/abuse.test.ts` (refusals).

import { isOwnerOpenEgress, SANDBOX_WORKSPACE_ROOT } from '@ethosagent/execution-sandbox';
import type { EgressPlan, SandboxSpec } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';

/** The label every Ethos box carries; `list`, `status` and `destroy` act only on containers that have it. */
export const MANAGED_LABEL = 'ethos.sandbox';
export const MANAGED_VALUE = 'managed';
export const BOX_PREFIX = 'ethos-box-';
export const DEFAULT_IMAGE = 'docker.io/library/node:24-bookworm';
export const PIDS_LIMIT = '512';
export const STOP_GRACE_SEC = '10';
/** Env var tagging one exec's processes so a timeout or abort can find them inside the box. */
export const EXEC_ID_ENV = 'ETHOS_EXEC_ID';

const BOX_ID = /^ethos-box-[0-9a-f]{32}$/;
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9_.\-/:@]{0,254}$/;
const DIGEST_PINNED = /@sha256:[a-f0-9]{64}$/i;
const TAG_KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const CONTAINER_ID = /^[0-9a-f]{64}$/;
const MAX_ENV_VALUE = 32 * 1024;

const bad = (message: string): SandboxProviderError =>
  new SandboxProviderError('unknown', false, message);

const hasControl = (s: string): boolean => s.includes('\0') || /[\r\n]/.test(s);

export function boxName(id: string): string {
  return `${BOX_PREFIX}${id}`;
}

/** The container name a handle names, or a refusal; the only way a caller string reaches `docker` as a target. */
export function assertBoxId(providerId: string): string {
  if (!BOX_ID.test(providerId)) throw bad(`invalid box id: ${JSON.stringify(providerId)}`);
  return providerId;
}

export function assertContainerId(id: string): string {
  if (!CONTAINER_ID.test(id))
    throw bad(`unexpected container id from docker: ${JSON.stringify(id)}`);
  return id;
}

export function assertTags(tags: Readonly<Record<string, string>>): void {
  for (const [k, v] of Object.entries(tags)) {
    if (!TAG_KEY.test(k) || k === MANAGED_LABEL) throw bad(`invalid tag key: ${JSON.stringify(k)}`);
    // A comma could add a second condition to a `--filter label=` word.
    if (v.length > 256 || hasControl(v) || v.includes(',')) throw bad(`invalid tag value for ${k}`);
  }
}

export function assertImage(image: string, requireDigest: boolean): string {
  if (!IMAGE_REF.test(image)) throw bad(`invalid image: ${JSON.stringify(image)}`);
  if (requireDigest && !DIGEST_PINNED.test(image)) {
    throw bad(`image must be pinned by digest (name@sha256:<64 hex>): ${JSON.stringify(image)}`);
  }
  return image;
}

export function assertAbsolutePath(path: string, what: 'cwd' | 'path'): string {
  if (!path.startsWith('/') || hasControl(path)) {
    throw bad(
      `invalid ${what}: ${JSON.stringify(path)} (an absolute path without control characters)`,
    );
  }
  return path;
}

/** Where the owner's workspace folder is mounted in the box (G-MSN-WSFOLDER). */
export const BOX_REPO_DIR = `${SANDBOX_WORKSPACE_ROOT}/repo`;
/** The box's git dir: inside the box only, never in the mounted host folder. */
export const BOX_GIT_DIR = `${SANDBOX_WORKSPACE_ROOT}/.mission-git`;

/**
 * The bind source of the one allowed mount: an absolute, normalized path with nothing docker's
 * `--mount` syntax could read as a second option (`,`), no quote and no control character, not `/`,
 * and nothing that names the docker socket. The host vet (`vetWorkspaceFolder`) is the real judge;
 * this is the argv-side refusal, so a resolver bug cannot put a hostile word on the command line.
 * Pinned by `__tests__/abuse.test.ts` ("refuses a workspace mount source").
 */
export function assertMountSource(path: string): string {
  const segments = path.split('/');
  if (
    !path.startsWith('/') ||
    path === '/' ||
    /[\0\r\n",]/.test(path) ||
    segments.includes('..') ||
    segments.includes('.') ||
    path.includes('//') ||
    /docker\.sock/.test(path)
  ) {
    throw bad(`invalid workspace mount source: ${JSON.stringify(path)}`);
  }
  return path;
}

export function assertCommand(cmd: string): string {
  if (cmd.includes('\0')) throw bad('invalid command: contains a NUL byte');
  return cmd;
}

/** `-e K=V` words for one exec. The value is in argv (visible to `ps` on this host while it runs); never in the box's config. */
export function envWords(env: Readonly<Record<string, string>>): string[] {
  const words: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_KEY.test(k) || k === EXEC_ID_ENV) throw bad(`invalid env name: ${JSON.stringify(k)}`);
    if (v.includes('\0') || v.length > MAX_ENV_VALUE) throw bad(`invalid env value for ${k}`);
    words.push('-e', `${k}=${v}`);
  }
  return words;
}

/**
 * `none` for block; the default bridge ONLY for the owner opt-in plan (`ownerOpenEgress`, G-MSN-WSNET). Any
 * other plan this provider cannot enforce, an open one included (it cannot deny the metadata floor), is
 * refused, never widened. Pinned by `__tests__/workspace-network.test.ts` and `provider.test.ts`.
 */
export function networkFor(egress: EgressPlan): 'none' | 'bridge' {
  if (egress.mode === 'block') return 'none';
  if (isOwnerOpenEgress(egress)) return 'bridge';
  throw new SandboxProviderError(
    'unsupported',
    false,
    `docker boxes enforce egress on or off only; ${egress.mode === 'open' ? 'deny entries' : egress.mode} cannot be honoured`,
  );
}

export function runArgs(o: {
  name: string;
  image: string;
  spec: SandboxSpec;
  requireDigest: boolean;
  /** The vetted host folder to mount read-write at `BOX_REPO_DIR` (G-MSN-WSFOLDER); absent: no mount. */
  mountSource?: string;
}): string[] {
  const { spec } = o;
  const source = o.mountSource === undefined ? undefined : assertMountSource(o.mountSource);
  if (!Number.isFinite(spec.cpu) || spec.cpu <= 0 || spec.cpu > 64) {
    throw bad(`invalid cpu: ${spec.cpu}`);
  }
  if (!Number.isInteger(spec.memoryMb) || spec.memoryMb < 64 || spec.memoryMb > 1_048_576) {
    throw bad(`invalid memory: ${spec.memoryMb} MB`);
  }
  assertTags(spec.tags);
  const network = networkFor(spec.egress);
  const image = assertImage(o.image, o.requireDigest);
  const labels = Object.entries(spec.tags).flatMap(([k, v]) => ['--label', `${k}=${v}`]);
  return [
    'run',
    '-d',
    '--init',
    '--name',
    o.name,
    '--label',
    `${MANAGED_LABEL}=${MANAGED_VALUE}`,
    ...labels,
    '--network',
    network,
    '--memory',
    `${spec.memoryMb}m`,
    '--memory-swap',
    `${spec.memoryMb}m`,
    '--cpus',
    String(spec.cpu),
    '--pids-limit',
    PIDS_LIMIT,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    ...(source === undefined
      ? []
      : [
          '--mount',
          `type=bind,source=${source},target=${BOX_REPO_DIR}`,
          '-e',
          `GIT_DIR=${BOX_GIT_DIR}`,
          '-e',
          `GIT_WORK_TREE=${BOX_REPO_DIR}`,
        ]),
    '--entrypoint',
    'sleep',
    '--',
    image,
    'infinity',
  ];
}

export function execArgs(o: {
  name: string;
  cmd: string;
  cwd?: string;
  env: Readonly<Record<string, string>>;
  stdin: boolean;
  execId: string;
}): string[] {
  const cwd = assertAbsolutePath(o.cwd ?? SANDBOX_WORKSPACE_ROOT, 'cwd');
  return [
    'exec',
    ...(o.stdin ? ['-i'] : []),
    '-w',
    cwd,
    '-e',
    `${EXEC_ID_ENV}=${o.execId}`,
    ...envWords(o.env),
    o.name,
    'sh',
    '-c',
    assertCommand(o.cmd),
  ];
}

/** Best-effort: kill every process of one exec by the id in its environment (the docker client's death does not stop them). */
export function killExecArgs(name: string, execId: string): string[] {
  return [
    'exec',
    name,
    'sh',
    '-c',
    'for d in /proc/[0-9]*; do tr "\\0" "\\n" < "$d/environ" 2>/dev/null | grep -qx "' +
      `${EXEC_ID_ENV}=$1" && kill -9 "\${d#/proc/}" 2>/dev/null; done; true`,
    'sh',
    execId,
  ];
}

export const inspectArgs = (name: string): string[] => [
  'inspect',
  '--format',
  `{{.State.Status}}|{{index .Config.Labels "${MANAGED_LABEL}"}}`,
  name,
];

/** The box's mounts as JSON (`{{json .Mounts}}`): what a restore compares with the vetted folder. */
export const MOUNTS_FORMAT = '{{json .Mounts}}';
export const mountsArgs = (name: string): string[] => ['inspect', '--format', MOUNTS_FORMAT, name];

/** The network the box was created on (`{{.HostConfig.NetworkMode}}`): what a restore compares with the owner's decision. */
export const NETWORK_MODE_FORMAT = '{{.HostConfig.NetworkMode}}';
export const networkModeArgs = (name: string): string[] => [
  'inspect',
  '--format',
  NETWORK_MODE_FORMAT,
  name,
];

export const WRITE_SCRIPT = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
