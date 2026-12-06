import { spawn } from 'node:child_process';
import { resolve, sep } from 'node:path';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface SandboxMount {
  hostPath: string;
  containerPath: string;
  mode: 'ro' | 'rw';
}

export interface RunOptions {
  stdin?: string;
  timeoutMs?: number;
  env?: string[];
  networkMode?: 'none' | 'bridge';
  memoryMb?: number;
  /** `--cpus` quota. Default 2, matching the previous hardcoded value. */
  cpu?: number;
  signal?: AbortSignal;
  mounts?: SandboxMount[];
  workdir?: string;
  requireDigest?: boolean;
}

const DIGEST_PINNED_IMAGE = /@sha256:[a-f0-9]{64}$/i;

const CLI_DEFAULT_TIMEOUT_MS = 120_000;
const DOCKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const IMAGE_REF = /^[A-Za-z0-9][A-Za-z0-9_.\-/:@]*$/;

export interface CliOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Test seam: replaces the process spawn (constructor option only). */
export type SpawnFn = (
  args: string[],
  stdin: string | undefined,
  timeoutMs: number,
  containerName?: string,
  signal?: AbortSignal,
) => Promise<ExecResult>;

function assertDockerName(value: string, what: string): void {
  if (!DOCKER_NAME.test(value)) {
    throw new Error(`Invalid ${what}: ${JSON.stringify(value)}`);
  }
}

function assertImageRef(value: string): void {
  if (!IMAGE_REF.test(value)) {
    throw new Error(`Invalid image ref: ${JSON.stringify(value)}`);
  }
}

function assertAbsolutePath(value: string, what: string): void {
  if (
    !value.startsWith('/') ||
    value.includes(':') ||
    value.includes('\n') ||
    value.includes('\r')
  ) {
    throw new Error(`Invalid ${what}: ${JSON.stringify(value)}`);
  }
}

/** `hostDest`, resolved lexically, must be `allowedRoot` or below it. */
function assertWithinRoot(hostDest: string, allowedRoot: string): void {
  const root = resolve(allowedRoot);
  const dest = resolve(hostDest);
  if (dest !== root && !dest.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new Error(
      `Refusing hostDest ${JSON.stringify(hostDest)}: outside the allowed root ${JSON.stringify(root)}`,
    );
  }
}

function assertMountHostPath(hostPath: string): void {
  if (hostPath.includes(':') || hostPath.includes('\n') || hostPath.includes('\r')) {
    throw new Error(`Invalid mount hostPath: ${JSON.stringify(hostPath)}`);
  }
}

function assertDigestPinned(image: string): void {
  if (!DIGEST_PINNED_IMAGE.test(image)) {
    throw new Error(
      `Image must be pinned by digest (…@sha256:<64 hex>), got: ${JSON.stringify(image)}`,
    );
  }
}

export function buildRunArgs(
  image: string,
  cmd: string[],
  opts: RunOptions,
  containerName: string,
): string[] {
  const {
    stdin,
    env = [],
    networkMode = 'none',
    memoryMb = 256,
    cpu = 2,
    mounts = [],
    workdir,
    requireDigest = false,
  } = opts;

  if (requireDigest) {
    assertDigestPinned(image);
  }

  for (const mount of mounts) {
    assertMountHostPath(mount.hostPath);
  }

  const args = ['docker', 'run', '--rm'];
  args.push('--name', containerName);
  if (stdin !== undefined) args.push('-i');
  args.push('--network', networkMode);
  args.push(`--memory=${memoryMb}m`);
  args.push('--memory-swap', `${memoryMb}m`); // disable swap
  args.push('--cpus', String(cpu));
  args.push('--pids-limit', '256');
  args.push('--cap-drop', 'ALL'); // drop all Linux capabilities
  args.push('--security-opt', 'no-new-privileges');
  for (const e of env) {
    args.push('-e', e);
  }
  for (const mount of mounts) {
    args.push('-v', `${mount.hostPath}:${mount.containerPath}:${mount.mode}`);
  }
  if (workdir !== undefined) {
    args.push('--workdir', workdir);
  }
  args.push('--', image, ...cmd);

  return args;
}

// ---------------------------------------------------------------------------
// DockerSandbox
// ---------------------------------------------------------------------------

export class DockerSandbox {
  private _available = false;

  /**
   * Names and ids of containers this instance created, each mapped to both refs of its create;
   * cpOut and removeContainer accept these.
   */
  private readonly created = new Map<string, readonly string[]>();
  /** Names this instance's listContainerNames reported for its filter; removeContainer accepts these. */
  private readonly listed = new Set<string>();

  constructor(private readonly spawnFn?: SpawnFn) {}

  async init(): Promise<void> {
    try {
      const result = await this.spawnRaw(['docker', 'info'], undefined, 5_000);
      this._available = result.exitCode === 0;
    } catch {
      this._available = false;
    }
  }

  isAvailable(): boolean {
    return this._available;
  }

  async run(image: string, cmd: string[], opts: RunOptions = {}): Promise<ExecResult> {
    if (!this._available) {
      return { stdout: '', stderr: 'Docker not available', exitCode: 1 };
    }

    const { stdin, timeoutMs = 30_000, signal } = opts;

    const containerName = `ethos-sandbox-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const args = buildRunArgs(image, cmd, opts, containerName);

    return this.spawnRaw(args, stdin, timeoutMs, containerName, signal);
  }

  /**
   * Typed container-lifecycle calls for eval workspace seeding. Each builds a
   * fixed argv here: there is no way to pass `docker` flags, mounts, `image
   * build/load/push`, or a copy into a container. The created container gets
   * no mounts and is never started. Enforced by the argument validators below
   * and pinned by `__tests__/cli.test.ts` (exact argv per method, abuse
   * refusals).
   */
  async createContainer(name: string, image: string, opts: CliOptions = {}): Promise<ExecResult> {
    assertDockerName(name, 'container name');
    assertImageRef(image);
    // Defence in depth: callers already pass digest refs (extractPublicWorkspace checks too).
    assertDigestPinned(image);
    const result = await this.spawnRaw(
      ['docker', 'create', '--network', 'none', '--name', name, image],
      undefined,
      opts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS,
      undefined,
      opts.signal,
    );
    if (result.exitCode === 0) {
      const id = result.stdout.trim();
      const refs = DOCKER_NAME.test(id) ? [name, id] : [name];
      for (const ref of refs) this.created.set(ref, refs);
    }
    return result;
  }

  /**
   * `docker cp <container>:<srcPath> <hostDest>`: container to host only, from a container this
   * instance created, into `allowedRoot` or below it (resolved lexically: a symlink under the
   * root is not followed here). Pinned by `__tests__/container-confinement.test.ts`.
   */
  async cpOut(
    container: string,
    srcPath: string,
    hostDest: string,
    allowedRoot: string,
    opts: CliOptions = {},
  ): Promise<ExecResult> {
    assertDockerName(container, 'container');
    assertAbsolutePath(srcPath, 'srcPath');
    assertAbsolutePath(hostDest, 'hostDest');
    assertAbsolutePath(allowedRoot, 'allowedRoot');
    this.assertOwned(container, false);
    assertWithinRoot(hostDest, allowedRoot);
    return this.spawnRaw(
      ['docker', 'cp', `${container}:${srcPath}`, hostDest],
      undefined,
      opts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS,
      undefined,
      opts.signal,
    );
  }

  /**
   * `docker rm -f` of a container this instance created, or one its own `listContainerNames`
   * reported (the harness's sibling containers). A removed container is forgotten. Pinned by
   * `__tests__/container-confinement.test.ts`.
   */
  async removeContainer(container: string, opts: CliOptions = {}): Promise<ExecResult> {
    assertDockerName(container, 'container');
    this.assertOwned(container, true);
    const result = await this.spawnRaw(
      ['docker', 'rm', '-f', container],
      undefined,
      opts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS,
      undefined,
      opts.signal,
    );
    this.forget(container);
    return result;
  }

  private assertOwned(container: string, allowListed: boolean): void {
    if (this.created.has(container) || (allowListed && this.listed.has(container))) return;
    throw new Error(`Refusing container ${JSON.stringify(container)}: not created by this sandbox`);
  }

  /** Drop `container` and, for a created one, the other ref of the same create. */
  private forget(container: string): void {
    this.listed.delete(container);
    for (const ref of this.created.get(container) ?? []) this.created.delete(ref);
  }

  /**
   * `docker ps -a --filter name=<nameFilter> --format {{.Names}}`: the names of
   * containers whose name contains `nameFilter`, one per line. The filter is a
   * container-name shape (no `=`, `,` or leading `-`), so it cannot add a
   * second filter or a flag; pinned by `__tests__/cli.test.ts`. Each listed name containing the
   * filter becomes removable by `removeContainer`.
   */
  async listContainerNames(nameFilter: string, opts: CliOptions = {}): Promise<ExecResult> {
    assertDockerName(nameFilter, 'container name filter');
    const result = await this.spawnRaw(
      ['docker', 'ps', '-a', '--filter', `name=${nameFilter}`, '--format', '{{.Names}}'],
      undefined,
      opts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS,
      undefined,
      opts.signal,
    );
    if (result.exitCode === 0) {
      for (const listed of result.stdout.split('\n').map((n) => n.trim())) {
        if (listed.includes(nameFilter) && DOCKER_NAME.test(listed)) this.listed.add(listed);
      }
    }
    return result;
  }

  /**
   * `docker context inspect --format {{.Endpoints.docker.Host}}`: the active context's daemon
   * endpoint (a `unix://` socket path, `tcp://…`, `ssh://…`). Fixed argv; pinned by
   * `__tests__/cli.test.ts`.
   */
  async contextEndpoint(opts: CliOptions = {}): Promise<ExecResult> {
    return this.spawnRaw(
      ['docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
      undefined,
      opts.timeoutMs ?? CLI_DEFAULT_TIMEOUT_MS,
      undefined,
      opts.signal,
    );
  }

  async cleanup(): Promise<void> {
    // Nothing to clean up for ephemeral containers (--rm)
  }

  // ---------------------------------------------------------------------------

  private spawnRaw(
    args: string[],
    stdin: string | undefined,
    timeoutMs: number,
    containerName?: string,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    if (this.spawnFn) return this.spawnFn(args, stdin, timeoutMs, containerName, signal);
    const [prog, ...rest] = args;
    return new Promise((resolve, reject) => {
      // If already aborted before spawning, reject immediately.
      if (signal?.aborted) {
        reject(new Error('Docker execution aborted'));
        return;
      }

      const child = spawn(prog, rest, { stdio: ['pipe', 'pipe', 'pipe'] });

      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;

      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const killContainer = () => {
        if (containerName) {
          spawn('docker', ['kill', containerName], { stdio: 'ignore' }).on('close', () => {
            spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
          });
        }
      };

      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr.on('data', (c: Buffer) => errChunks.push(c));

      if (stdin !== undefined) {
        child.stdin.write(stdin, 'utf-8');
      }
      child.stdin.end();

      const onAbort = () => {
        if (settled) return;
        cleanup();
        child.kill('SIGKILL');
        killContainer();
        reject(new Error('Docker execution aborted'));
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        if (settled) return;
        cleanup();
        child.kill('SIGKILL');
        killContainer();
        reject(new Error(`Docker command timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.on('close', (code, closeSignal) => {
        if (settled) return;
        cleanup();
        // A docker CLI killed by a signal has no exit code: it is a failure,
        // never exit 0. (The timeout and abort paths above settle first.)
        if (code === null) {
          reject(new Error(`Docker command killed by signal ${closeSignal ?? 'unknown'}`));
          return;
        }
        resolve({
          stdout: Buffer.concat(outChunks).toString('utf-8'),
          stderr: Buffer.concat(errChunks).toString('utf-8'),
          exitCode: code,
        });
      });

      child.on('error', (err) => {
        if (settled) return;
        cleanup();
        reject(err);
      });
    });
  }
}
