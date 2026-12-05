// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fs_reach substitution
// tokens (`${ETHOS_HOME}` etc.) are literal markers resolved at runtime, not JS
// template strings.
import { type ChildProcess, spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
// The fs_reach derivation is SHARED with the app-layer ScopedStorage scope
// (packages/core/src/fs-reach.ts). Two copies would drift into silent data
// loss: a write ScopedStorage permits but no mount backs is written into the
// container's ephemeral layer and discarded by `docker run --rm`.
import {
  defaultEthosStateDirs,
  deriveFsReachPaths,
  type FsReachVars,
  personalityWriteDeny,
  substitute,
} from '@ethosagent/core';
import {
  type Constitution,
  DOCKER_UNAVAILABLE_REMEDY,
  type ExecChunk,
  type ExecOpts,
  type ExecRpcResponse,
  type ExecSession,
  type ExecutionBackend,
  type ExecutionBackendConfig,
  foldForDeny,
  isPersonalityDefinitionPath,
  isUnmappablePathAlias,
  type Logger,
  type MountSpec,
  type PersonalityConfig,
  type SandboxAttestation,
  type SecretsResolver,
  type ToolRemedy,
} from '@ethosagent/types';
import {
  encodeFrame,
  FrameParser,
  type HostFrame,
  RPC_PROTOCOL_VERSION,
  RpcProtocolError,
  RpcVersionMismatchError,
  type ShimFrame,
} from './frames';

// Re-exported so downstream consumers (and this package's tests) keep importing
// the fs_reach substitution failure from the backend that throws it, even though
// the canonical class now lives in core alongside the shared derivation.
export { EmptySubstitutionError } from '@ethosagent/core';
export * from './frames';

export class ExecAbortedError extends Error {
  readonly code = 'EXEC_ABORTED';
  constructor(message = 'Execution aborted') {
    super(message);
    this.name = 'ExecAbortedError';
  }
}

export class ExecTimeoutError extends Error {
  readonly code = 'EXEC_TIMEOUT';
  constructor(message = 'Execution timed out') {
    super(message);
    this.name = 'ExecTimeoutError';
  }
}

export class InvalidImageRefError extends Error {
  readonly code = 'INVALID_IMAGE_REF';
  readonly remedy: ToolRemedy;
  constructor(public readonly ref: string) {
    super(`Image ref must be digest-pinned (@sha256:): ${ref}`);
    this.name = 'InvalidImageRefError';
    this.remedy = {
      id: this.code,
      summary: `execution.docker.image "${ref}" must be digest-pinned: pin it to @sha256:<digest> in config.yaml on the host that runs Ethos.`,
      where: 'config',
      safeToAutoApply: false,
    };
  }
}

/**
 * The image this document recommends operators pin for `execution.docker.image`
 * when they have no project-specific one. Named here so the refusal below, the
 * doctor line and docs/content/using/reference/config-yaml.md say the same
 * thing. NEVER used as a default: an unpinned tag is not a sandbox image, and a
 * baked-in digest would silently age. The operator pins the digest they pulled.
 */
export const RECOMMENDED_DOCKER_IMAGE = 'node:24-bookworm';

/** Where the `execution.docker.*` keys are documented. */
export const DOCKER_IMAGE_DOCS_URL =
  'https://ethosagent.ai/docs/using/reference/config-yaml#execution-docker';

/**
 * The refusal every docker-posture exec tool returns when no
 * `execution.docker.image` is configured. One sentence source, shared by the
 * backend error, `ethos doctor` and the character sheet (via the posture's
 * `dockerImageMissing`), so the three cannot drift apart.
 */
export const DOCKER_IMAGE_MISSING_MESSAGE =
  'Docker sandbox has no image configured, so exec tools (terminal, run_code, run_tests, lint, process_*) cannot run. ' +
  'Set execution.docker.image: <image>@sha256:<digest> in ~/.ethos/config.yaml. ' +
  `Recommended: ${RECOMMENDED_DOCKER_IMAGE} (bash, node, python3, git) — pin it with ` +
  `\`docker pull ${RECOMMENDED_DOCKER_IMAGE} && docker inspect --format '{{index .RepoDigests 0}}' ${RECOMMENDED_DOCKER_IMAGE}\`. ` +
  `Docs: ${DOCKER_IMAGE_DOCS_URL}`;

/**
 * No `execution.docker.image` — thrown before any `docker` process is spawned.
 * Distinct from {@link InvalidImageRefError}, which reports a value that IS set
 * but is not digest-pinned; an empty ref there read as a malformed value when
 * the actual problem was a key nobody had set.
 */
/** Throws {@link InvalidImageRefError} unless `image` is digest-pinned. The
 *  start paths run this BEFORE the image preflight, so a garbage ref is never
 *  handed to `docker`. */
function assertDigestPinned(image: string): void {
  if (!image.includes('@sha256:')) throw new InvalidImageRefError(image);
}

export class MissingDockerImageError extends Error {
  readonly code = 'DOCKER_IMAGE_MISSING';
  readonly remedy: ToolRemedy;
  constructor() {
    super(DOCKER_IMAGE_MISSING_MESSAGE);
    this.name = 'MissingDockerImageError';
    this.remedy = {
      id: this.code,
      summary: `No sandbox image is configured: set execution.docker.image to a digest-pinned image (recommended ${RECOMMENDED_DOCKER_IMAGE}) in config.yaml on the host that runs Ethos. See the error text for the pin command.`,
      where: 'config',
      safeToAutoApply: false,
    };
  }
}

/**
 * `execution.docker.image` is configured but not in the local Docker cache of
 * the host running Ethos. `--pull=never` stays (plan D5), so the fix is an
 * explicit, digest-pinned, deterministic `docker pull` (D6: safeToAutoApply).
 * Thrown by the image preflight (`DockerExecutionBackend.preflightImage`) and
 * by the session start when `docker run` reports a missing image. Pinned by
 * `__tests__/image-preflight.test.ts` and `__tests__/docker-run-stderr.test.ts`.
 */
export class DockerImageNotPulledError extends Error {
  readonly code = 'DOCKER_IMAGE_NOT_PULLED';
  readonly remedy: ToolRemedy;
  constructor(public readonly ref: string) {
    super(
      `Docker sandbox image is not pulled on the host running Ethos: ${ref}. Run \`docker pull ${ref}\` on that host.`,
    );
    this.name = 'DockerImageNotPulledError';
    this.remedy = {
      id: this.code,
      summary:
        'The sandbox image is configured but not in the local Docker cache of the host running Ethos.',
      command: `docker pull ${ref}`,
      where: 'host',
      safeToAutoApply: true,
    };
  }
}

/** Longest stderr a {@link DockerRunError} keeps. */
const DOCKER_RUN_STDERR_MAX = 500;
/** Stderr bytes read from `docker run` before the rest is dropped. */
const DOCKER_RUN_STDERR_READ_MAX = 4096;

/**
 * `docker run` exited non-zero for a reason Ethos does not recognise. Carries
 * the (capped) stderr instead of discarding it, and NO remedy: the cause is
 * unknown, and a guessed fix would be a new wrong diagnosis (plan D7).
 */
export class DockerRunError extends Error {
  readonly code = 'DOCKER_RUN_FAILED';
  readonly stderr: string;
  constructor(
    public readonly exitCode: number | null,
    stderr: string,
    signal: NodeJS.Signals | null = null,
  ) {
    const kept = stderr.trim().slice(0, DOCKER_RUN_STDERR_MAX);
    super(
      signal !== null
        ? `docker run killed by ${signal}: ${kept}`
        : `docker run failed (exit ${exitCode}): ${kept}`,
    );
    this.name = 'DockerRunError';
    this.stderr = kept;
  }
}

export class DockerUnavailableError extends Error {
  readonly code = 'DOCKER_UNAVAILABLE';
  readonly remedy: ToolRemedy = DOCKER_UNAVAILABLE_REMEDY;
  constructor() {
    super('Docker is not available; refusing to fall back to local execution');
    this.name = 'DockerUnavailableError';
  }
}

export class ForbiddenMountError extends Error {
  readonly code = 'FORBIDDEN_MOUNT';
  readonly remedy: ToolRemedy;
  constructor(public readonly path: string) {
    super(`Refusing to mount a forbidden host path: ${path}`);
    this.name = 'ForbiddenMountError';
    this.remedy = {
      id: this.code,
      summary:
        'Remove the refused path (named in the error) from fs_reach in the personality or config.yaml; it is refused on purpose.',
      where: 'config',
      safeToAutoApply: false,
    };
  }
}

export class ConstitutionMountError extends Error {
  readonly code = 'CONSTITUTION_MOUNT_DENIED';
  readonly remedy: ToolRemedy;
  constructor(
    public readonly path: string,
    public readonly reason: string,
  ) {
    super(`Refusing to mount "${path}": ${reason}`);
    this.name = 'ConstitutionMountError';
    this.remedy = {
      id: this.code,
      summary:
        'Remove the denied path (named in the error) from fs_reach in the personality or config.yaml; the constitution denies it.',
      where: 'config',
      safeToAutoApply: false,
    };
  }
}

/**
 * Built-in critical denylist (review A2). These host paths grant container
 * escape (docker socket) or expose the host kernel/devices; `mountsFor`
 * refuses them UNCONDITIONALLY — independent of any constitution. A path is
 * forbidden if its resolved absolute form equals a denied root or is nested
 * under one (e.g. `/proc/self`, `/dev/mem`).
 */
const FORBIDDEN_MOUNT_ROOTS = [
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/proc',
  '/sys',
  '/dev',
] as const;

/** Ephemeral writable scratch (review #5). tmpfs — not a host bind mount. */
const SCRATCH_TMPFS_PATHS = ['/tmp', '/home/sandbox'] as const;

/**
 * Scratch tmpfs entries that don't collide with a derived fs_reach mount.
 * Precedence: an explicit fs_reach bind mount wins over the convenience
 * scratch tmpfs — when both target the same mount point, Docker rejects the
 * container ("Duplicate mount point"), so we drop the scratch entry and let
 * the fs_reach bind provide that path.
 */
export function scratchTmpfsFor(mounts: MountSpec[]): string[] {
  const mounted = new Set(mounts.map((m) => m.containerPath));
  return SCRATCH_TMPFS_PATHS.filter((p) => !mounted.has(p));
}

/**
 * `--workdir` args for a requested `ExecOpts.cwd` — empty when the path is not
 * one the container can actually see.
 *
 * `mountsFor` binds with identity mapping (`hostPath === containerPath`), so a
 * mounted host path exists at the same absolute path inside the container and
 * `-w` lands the shell exactly where the file tools write. A path OUTSIDE the
 * mount set is the dangerous case: Docker does not fail on it, it CREATES the
 * directory in the container's own writable layer, and `docker run --rm`
 * discards whatever is written there — the same silent data loss the fs_reach
 * parity test exists to prevent. So an unmounted cwd is dropped and the image's
 * own WORKDIR stands, which is exactly what every cwd got before this flag
 * existed. A personality that declares `fs_reach.workdir` always lands in the
 * mounted branch: `deriveFsReachPaths` injects a declared workdir into both the
 * read and the write list, so it is always bound.
 */
export function workdirArgsFor(cwd: string | undefined, mounts: MountSpec[]): string[] {
  if (!cwd) return [];
  const containerPath = resolvePath(cwd);
  return mounts.some((m) => m.containerPath === containerPath) ? ['--workdir', containerPath] : [];
}

/**
 * Resolve a personality's `safety.network` policy to the binary container
 * network posture (Phase 2a, review g). The OS-layer gate is binary —
 * `bridge` (open egress) or `none` (air-gapped) — because per-hostname egress
 * filtering is an explicit follow-up (it needs a filtering proxy plus
 * direct-to-IP handling; see plan §(g)).
 *
 * Resolution (SAFE-by-default — only an explicit open-egress opt-in yields
 * `bridge`):
 *
 *   - no `safety.network` block            → deny-all → `none` (unspecified is safe)
 *   - `allow` is an empty array `[]`        → deny-all → `none`
 *       (matches the constitution A5 deny-all signal in
 *        `extensions/constitution`: `isDenyAll = Array.isArray(allow) &&
 *        allow.length === 0`; the OS gate MUST agree so a constitution that
 *        forbids hosts is honored at the container layer, not just at load.)
 *   - `allow` is a non-empty allowlist      → deny-all → `none`
 *       (per-host filtering is deferred; we cannot honor the allowlist at the
 *        OS layer, so we fail safe rather than open the whole bridge.)
 *   - `allow` is absent (network block set) → allow-all → `bridge`
 *       (open public internet — the same "empty/absent allow = open" reading
 *        SafeFetch uses in `packages/safety/network/src/policy.ts`.)
 *
 * The host-side `SafeFetch` allow[]/deny[]/allow_private_urls enforcement is
 * unchanged — this gate is the complementary OS-layer egress control for
 * shell/code, not a replacement.
 */
export function resolveNetworkMode(p?: PersonalityConfig): 'none' | 'bridge' {
  const network = p?.safety?.network;
  if (!network) return 'none';
  // `allow` present (even as `[]`) means the personality constrains egress to
  // specific hosts — which the binary OS gate cannot honor — so we fail safe.
  if (network.allow !== undefined) return 'none';
  return 'bridge';
}

/** Output byte ceiling per exec (review #6). Past this the exec is killed. */
const MAX_EXEC_OUTPUT_BYTES = 1_000_000;

/**
 * True when `p` starts with macOS's `/.nofollow` (in any case). The deny fold
 * reads `/.nofollow/<abs>` as `<abs>`, but a bind of it would still bind a
 * path spelled around every floor here (verification round G3).
 */
function isMacNoFollowPath(p: string): boolean {
  return foldForDeny(p.split('/')[1] ?? '') === '.nofollow';
}

/**
 * True when `p` resolves to or under one of the forbidden mount roots.
 * Exported so the wiring-layer `fs_reach` directory pre-creation reuses THIS
 * denylist rather than growing a second one that could disagree with it.
 */
export function isForbiddenMount(p: string): boolean {
  const abs = resolvePath(p);
  return FORBIDDEN_MOUNT_ROOTS.some((root) => abs === root || abs.startsWith(`${root}/`));
}

/**
 * Resolve a host path's real (symlink-followed) target (F5). `resolvePath` is
 * purely lexical, so a declared mount that is a SYMLINK to `/var/run/docker.sock`
 * (or `/proc`, `/dev`, …) would pass the lexical denylist while Docker follows
 * the link into the forbidden target. Re-checking the realpath closes that
 * bypass. Non-existent paths have no real target — `realpathSync` throws ENOENT;
 * we fall back to the lexical path (the not-yet-created case is still subject to
 * the lexical check, and Docker creates a fresh dir, not a forbidden target).
 */
function realPathOrLexical(hostPath: string): string {
  try {
    return realpathSync(hostPath);
  } catch {
    return hostPath;
  }
}

/** A host path and its realpath, deduplicated — the two names a bind is judged by. */
function spellings(hostPath: string): string[] {
  return [...new Set([hostPath, realPathOrLexical(hostPath)])];
}

/** True when `hostPath` exists on the host (it has a realpath). */
function hostPathExists(hostPath: string): boolean {
  try {
    realpathSync(hostPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether bind-mount sources on this host resolve case-insensitively: macOS
 * and Windows by default (APFS/NTFS, as Docker Desktop shares them). Decided
 * by platform, not probed — a probe of one directory says nothing about the
 * next. LIMITATION: a Linux host with case-folding directories (ext4
 * `casefold`) is treated as case-sensitive.
 */
function defaultHostFoldsCase(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32';
}

/** True when `path` equals `prefix` or is nested under it (path-segment safe). */
function isUnderPath(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
}

/**
 * Enforce the operator constitution's filesystem mount policy against an
 * already-resolved host path (F2). Unlike the load-time `enforceConstitution`
 * check — which only sees a personality's DECLARED `fs_reach` and is skipped
 * entirely when `fs_reach` is empty — this runs against the ACTUAL derived mount
 * set, so the `ownDir`/`skills`/`cwd` defaults a personality with no `fs_reach`
 * gets are covered too. Throws `ConstitutionMountError` on the first violation.
 *
 * - `deniedPathPrefixes`: refuse any mount at or under a denied prefix.
 * - `allowedMountRoots` (when non-empty): every mount must sit under at least
 *   one allowed root; otherwise refuse. An empty/absent list is permissive.
 *
 * The built-in `FORBIDDEN_MOUNT_ROOTS` denylist still applies unconditionally
 * on top (checked separately in `mountsFor`).
 */
function checkConstitutionMount(
  hostPath: string,
  constitution: Constitution | undefined,
  vars: FsReachVars,
): void {
  const fs = constitution?.filesystem;
  if (!fs) return;

  const denied = (fs.deniedPathPrefixes ?? []).map((d) => substitute(d, vars));
  for (const prefix of denied) {
    if (isUnderPath(hostPath, prefix)) {
      throw new ConstitutionMountError(hostPath, `under constitution denied prefix "${prefix}"`);
    }
  }

  const roots = (fs.allowedMountRoots ?? []).map((r) => substitute(r, vars));
  if (roots.length > 0 && !roots.some((root) => isUnderPath(hostPath, root))) {
    throw new ConstitutionMountError(
      hostPath,
      'outside the constitution allowedMountRoots allowlist',
    );
  }
}

/**
 * Queue-backed async generator that streams interleaved stdout/stderr chunks
 * from a spawned child process. Self-contained per backend (duplicated, not
 * shared) so each execution package has zero cross-package coupling.
 *
 * Two modes, gated on `opts.rpc` (tools-as-code-api Lane A):
 *
 * - Absent → today's path, byte-identical: raw stdout/stderr passthrough,
 *   stdin written once then ended.
 * - Present → framed mode: the container's stdout carries shim frames, which
 *   are demultiplexed HERE — before `withByteCeiling` — so the output byte
 *   ceiling counts only `output` frames, never RPC traffic. `opts.stdin` is
 *   delivered as a `script` frame and stdin stays OPEN so `rpc_response`
 *   frames can flow back for the execution's lifetime. `rpc_request` frames
 *   are answered via `opts.rpc.onRequest`, serialized (one in-flight call at
 *   a time), off the chunk-pump path — so a slow (or never-resolving) handler
 *   cannot stall or outlive the exec stream: timeout/abort still kill the
 *   container and terminate the stream, and a response that completes after
 *   teardown is dropped, not written to a dead pipe.
 *
 * Exported for transport unit tests (driven with a scripted fake child — no
 * Docker needed); not part of the backend's public contract.
 */
export async function* streamChild(
  child: ChildProcess,
  opts: ExecOpts,
  killContainer: () => void,
): AsyncIterable<ExecChunk> {
  const chunks: ExecChunk[] = [];
  let done = false;
  let error: Error | null = null;
  let resolveNext: (() => void) | null = null;
  let exitCode: number | null = null;

  const rpc = opts.rpc;
  let rpcTeardown: (() => void) | null = null;
  if (rpc) {
    const parser = new FrameParser();
    let sawHello = false;
    let closed = false;
    let rpcChain: Promise<void> = Promise.resolve();
    rpcTeardown = () => {
      closed = true;
      try {
        child.stdin?.end();
      } catch {
        /* container already gone */
      }
    };
    const failProtocol = (err: Error) => {
      error = err;
      child.kill('SIGKILL');
      killContainer();
      done = true;
      resolveNext?.();
    };
    const writeFrame = (frame: HostFrame) => {
      if (closed || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(encodeFrame(frame));
      } catch {
        /* container died mid-write; the stream error surfaces separately */
      }
    };
    const onFrame = (frame: ShimFrame): void => {
      if (!sawHello) {
        if (frame.type !== 'hello') {
          failProtocol(new RpcProtocolError(`first frame must be 'hello', got '${frame.type}'`));
        } else if (frame.version !== RPC_PROTOCOL_VERSION) {
          failProtocol(new RpcVersionMismatchError(RPC_PROTOCOL_VERSION, frame.version));
        } else {
          sawHello = true;
        }
        return;
      }
      if (frame.type === 'output') {
        chunks.push({ stream: frame.stream, data: frame.data });
        return;
      }
      if (frame.type === 'rpc_request') {
        const { id, name, args } = frame;
        // Serialized v1 contract: requests are answered strictly in order.
        rpcChain = rpcChain.then(async () => {
          let res: ExecRpcResponse;
          try {
            res = await rpc.onRequest({ name, args });
          } catch (err) {
            // Errors are data on this boundary; a throwing handler must not
            // wedge the shim's blocked client.
            res = {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
              code: 'rpc_handler_error',
            };
          }
          writeFrame({ type: 'rpc_response', id, ...res });
        });
        return;
      }
      failProtocol(new RpcProtocolError(`unexpected frame type '${frame.type}'`));
    };
    child.stdout?.on('data', (c: Buffer) => {
      let frames: ShimFrame[];
      try {
        frames = parser.push(c);
      } catch (err) {
        failProtocol(err instanceof Error ? err : new RpcProtocolError(String(err)));
        return;
      }
      for (const frame of frames) {
        if (done) break;
        onFrame(frame);
      }
      resolveNext?.();
    });
  } else {
    child.stdout?.on('data', (c: Buffer) => {
      chunks.push({ stream: 'stdout', data: c.toString('utf-8') });
      resolveNext?.();
    });
  }
  child.stderr?.on('data', (c: Buffer) => {
    chunks.push({ stream: 'stderr', data: c.toString('utf-8') });
    resolveNext?.();
  });
  // `docker run` exits with the in-container command's exit code (bash -lc cmd).
  child.on('close', (code) => {
    exitCode = code ?? null;
    done = true;
    resolveNext?.();
  });
  child.on('error', (err: Error) => {
    error = err;
    done = true;
    resolveNext?.();
  });

  const timeoutMs = opts.timeoutMs ?? 30000;
  const timer = setTimeout(() => {
    error = new ExecTimeoutError();
    child.kill('SIGKILL');
    killContainer();
    done = true;
    resolveNext?.();
  }, timeoutMs);

  const signal = opts.signal;
  if (signal) {
    if (signal.aborted) {
      error = new ExecAbortedError();
      done = true;
    } else {
      signal.addEventListener(
        'abort',
        () => {
          error = new ExecAbortedError();
          child.kill('SIGKILL');
          killContainer();
          done = true;
          resolveNext?.();
        },
        { once: true },
      );
    }
  }

  if (rpc) {
    // Framed mode: deliver the script as frame 0 and keep stdin OPEN — the
    // rpc_response frames flow back on it for the execution's lifetime.
    child.stdin?.write(
      encodeFrame({ type: 'script', version: RPC_PROTOCOL_VERSION, code: opts.stdin ?? '' }),
    );
  } else {
    if (opts.stdin !== undefined) child.stdin?.write(opts.stdin, 'utf-8');
    child.stdin?.end();
  }

  try {
    while (true) {
      while (chunks.length > 0) {
        const c = chunks.shift();
        if (c) yield c;
      }
      if (error) throw error;
      if (done) {
        while (chunks.length > 0) {
          const c = chunks.shift();
          if (c) yield c;
        }
        yield { stream: 'exit', code: exitCode ?? -1 };
        break;
      }
      await new Promise<void>((r) => {
        resolveNext = r;
      });
    }
  } finally {
    clearTimeout(timer);
    rpcTeardown?.();
  }
}

/**
 * Byte-ceiling wrapper (review #6). Counts bytes yielded by `inner`; once the
 * running total exceeds `maxBytes` it kills the child + container, emits a
 * final stderr truncation marker, and stops. The cap is enforced HERE — inside
 * the exec stream — so host memory stays bounded regardless of downstream
 * result trimming.
 */
export async function* withByteCeiling(
  inner: AsyncIterable<ExecChunk>,
  maxBytes: number,
  onCeiling: () => void,
): AsyncIterable<ExecChunk> {
  let total = 0;
  for await (const chunk of inner) {
    // The terminal exit chunk carries no payload — pass it through untouched so
    // the exit code survives truncation, and don't count it toward the ceiling.
    if (chunk.stream === 'exit') {
      yield chunk;
      continue;
    }
    total += Buffer.byteLength(chunk.data, 'utf-8');
    if (total > maxBytes) {
      onCeiling();
      yield { stream: 'stderr', data: `\n[output truncated at ${maxBytes} bytes]\n` };
      return;
    }
    yield chunk;
  }
}

/** `--cpus` applied when `execution.docker.cpu` is unset. */
const DEFAULT_CPUS = 2;

/**
 * Storage drivers that enforce `--storage-opt size=` on their own, whatever
 * they are backed by, so naming the driver is proof enough. `overlay2` is
 * deliberately absent: it needs xfs project quotas, which no `docker info`
 * field reports, so it is proven by probe instead — see
 * {@link DockerExecutionBackend.resolveDiskQuotaMb}. Every other driver —
 * `vfs`, the legacy `overlay` — makes `docker create` FAIL with the option
 * present, so those skip the quota with one warning rather than breaking
 * every sandbox.
 */
const DISK_QUOTA_DRIVERS = new Set(['btrfs', 'zfs', 'devicemapper', 'windowsfilter']);

/**
 * Backing filesystems on which `overlay2` CAN carry a size quota. overlay2
 * implements `--storage-opt size=` with filesystem project quotas, which only
 * xfs provides — and only when that xfs is mounted with `pquota`. `docker
 * info` names the filesystem but never the mount option, so this set narrows
 * the capability probe to the one genuinely ambiguous case; `extfs` and
 * everything else skip with a warning and spawn nothing.
 */
const OVERLAY2_QUOTA_FILESYSTEMS = new Set(['xfs']);

/** What the daemon reports about its storage layer. */
export interface StorageDriverInfo {
  driver: string;
  /** `docker info`'s `Backing Filesystem`; absent on drivers that report none. */
  backingFilesystem: string | null;
}

/** The one pair `docker info` cannot answer for: overlay2 on xfs, where quota
 *  support hinges on the unreported `pquota` mount option. */
function needsQuotaProbe(info: StorageDriverInfo): boolean {
  return (
    info.driver === 'overlay2' &&
    info.backingFilesystem !== null &&
    OVERLAY2_QUOTA_FILESYSTEMS.has(info.backingFilesystem)
  );
}

/**
 * `--storage-opt size=<N>m` for a MB quota. Docker's size parser takes an `m`
 * suffix, so the requested bound is emitted EXACTLY — rounding up to whole GB
 * would silently weaken a small quota by up to 1024x.
 */
function diskQuotaArgs(diskMb: number | undefined): string[] {
  if (diskMb === undefined) return [];
  return ['--storage-opt', `size=${diskMb}m`];
}

/**
 * Prove `--storage-opt size=` on this daemon by creating a container with the
 * option and removing it again. `docker create` is enough — it is the call the
 * daemon rejects when project quotas are off — and the container never runs.
 * Any failure at all (option refused, image missing, docker gone) answers
 * "not supported", so an unprovable daemon loses the quota instead of losing
 * every sandbox. The `rm` runs in a `finally` so a create that unexpectedly
 * succeeded still leaves nothing behind.
 */
async function defaultQuotaProbe(image: string, diskMb: number): Promise<boolean> {
  if (!image) return false;
  const name = `ethos-quota-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    return await new Promise<boolean>((resolve) => {
      // best-effort: a failed probe answers "not supported"; the caller warns and drops the quota
      const child = spawn(
        'docker',
        [
          'create',
          '--pull=never',
          '--name',
          name,
          '--storage-opt',
          `size=${diskMb}m`,
          image,
          'true',
        ],
        { stdio: 'ignore' },
      );
      child.on('close', (code) => resolve(code === 0));
      child.on('error', () => resolve(false));
    });
  } catch {
    return false;
  } finally {
    await new Promise<void>((resolve) => {
      // best-effort: teardown of the throwaway probe container; nothing to report
      const rm = spawn('docker', ['rm', '-f', name], { stdio: 'ignore' });
      rm.on('close', () => resolve());
      rm.on('error', () => resolve());
    });
  }
}

/**
 * Read the daemon's storage driver and its backing filesystem. `null` when
 * docker cannot be asked. The `Backing Filesystem` row lives in `DriverStatus`,
 * so the template pulls it out by name; drivers that report none yield ''.
 */
function defaultStorageDriverCheck(): Promise<StorageDriverInfo | null> {
  const format =
    '{{.Driver}}\t{{range .DriverStatus}}{{if eq (index . 0) "Backing Filesystem"}}{{index . 1}}{{end}}{{end}}';
  return new Promise<StorageDriverInfo | null>((resolve) => {
    try {
      // best-effort: a daemon that cannot be asked yields null and the caller degrades
      const child = spawn('docker', ['info', '--format', format], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.on('data', (c: Buffer) => {
        out += c.toString();
      });
      child.on('close', (exitCode) => {
        if (exitCode !== 0) return resolve(null);
        const [driver = '', backing = ''] = out.trim().split('\t');
        resolve({ driver: driver.trim(), backingFilesystem: backing.trim() || null });
      });
      child.on('error', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

/**
 * Build `docker run` args (after the program name). Pure — no spawning.
 * Throws InvalidImageRefError unless the image is digest-pinned (@sha256:).
 */
export function buildDockerArgs(opts: {
  image: string;
  cmd: string;
  containerName: string;
  memoryMb: number;
  /** `--cpus` quota. Default 2. */
  cpu?: number;
  /** `--storage-opt size=` quota, emitted in MB exactly as given. Omitted when unset. */
  diskMb?: number;
  networkMode: 'none' | 'bridge';
  uid: number;
  gid: number;
  stdin: boolean;
  env?: Record<string, string>;
  mounts?: MountSpec[];
  tmpfs?: readonly string[];
  /** `ExecOpts.cwd`. Emitted as `--workdir` only when it is mounted — see
   *  {@link workdirArgsFor}. */
  cwd?: string;
}): string[] {
  if (!opts.image.includes('@sha256:')) {
    throw new InvalidImageRefError(opts.image);
  }
  const args: string[] = ['run', '--rm', '--name', opts.containerName];
  if (opts.stdin) args.push('-i');
  args.push('--network', opts.networkMode);
  args.push(`--memory=${opts.memoryMb}m`, '--memory-swap', `${opts.memoryMb}m`);
  args.push('--cpus', String(opts.cpu ?? DEFAULT_CPUS), '--pids-limit', '256');
  args.push(...diskQuotaArgs(opts.diskMb));
  args.push('--cap-drop', 'ALL', '--security-opt', 'no-new-privileges');
  // uid/gid are -1 on Windows; CI is macOS/Linux
  if (opts.uid >= 0 && opts.gid >= 0) {
    args.push('--user', `${opts.uid}:${opts.gid}`);
  }
  args.push('--pull=never');
  // Ephemeral writable scratch (review #5) — discarded on container teardown.
  for (const path of opts.tmpfs ?? []) {
    args.push('--tmpfs', path);
  }
  // Host bind mounts derived from fs_reach (review d). The container sees ONLY
  // these host paths; nothing else from the host is reachable.
  for (const m of opts.mounts ?? []) {
    args.push('-v', `${m.hostPath}:${m.containerPath}:${m.mode}`);
  }
  args.push(...workdirArgsFor(opts.cwd, opts.mounts ?? []));
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      args.push('-e', `${k}=${v}`);
    }
  }
  args.push('--', opts.image, 'bash', '-lc', opts.cmd);
  return args;
}

/**
 * Build `docker run -d ... sleep infinity` args for a long-lived session
 * container. Distinct from buildDockerArgs (which is `--rm` + `bash -lc cmd`):
 * this keeps the container alive so a persistent `docker exec` shell can run
 * many commands against it. Throws InvalidImageRefError unless digest-pinned.
 */
export function buildKeepAliveArgs(opts: {
  image: string;
  containerName: string;
  memoryMb: number;
  /** `--cpus` quota. Default 2. */
  cpu?: number;
  /** `--storage-opt size=` quota, emitted in MB exactly as given. Omitted when unset. */
  diskMb?: number;
  networkMode: 'none' | 'bridge';
  uid: number;
  gid: number;
  mounts?: MountSpec[];
  tmpfs?: readonly string[];
  /** `ExecOpts.cwd` of the exec that started the session. Emitted as
   *  `--workdir` only when it is mounted — see {@link workdirArgsFor}. The
   *  container's workdir is inherited by every later `docker exec` on it. */
  cwd?: string;
}): string[] {
  if (!opts.image.includes('@sha256:')) {
    throw new InvalidImageRefError(opts.image);
  }
  const args: string[] = ['run', '-d', '--name', opts.containerName];
  args.push('--network', opts.networkMode);
  args.push(`--memory=${opts.memoryMb}m`, '--memory-swap', `${opts.memoryMb}m`);
  args.push('--cpus', String(opts.cpu ?? DEFAULT_CPUS), '--pids-limit', '256');
  args.push(...diskQuotaArgs(opts.diskMb));
  args.push('--cap-drop', 'ALL', '--security-opt', 'no-new-privileges');
  if (opts.uid >= 0 && opts.gid >= 0) {
    args.push('--user', `${opts.uid}:${opts.gid}`);
  }
  args.push('--pull=never');
  for (const path of opts.tmpfs ?? []) {
    args.push('--tmpfs', path);
  }
  for (const m of opts.mounts ?? []) {
    args.push('-v', `${m.hostPath}:${m.containerPath}:${m.mode}`);
  }
  args.push(...workdirArgsFor(opts.cwd, opts.mounts ?? []));
  args.push('--', opts.image, 'sleep', 'infinity');
  return args;
}

/** Every confinement property unproven — what `attest()` reports where it cannot tell. */
const UNPROVEN: SandboxAttestation = {
  readonlyRootFs: false,
  noHostMounts: false,
  egressControlled: false,
  noDockerSocket: false,
  nonRoot: false,
  noPrivileged: false,
  noCapAdd: false,
  capDropAll: false,
  noNewPrivs: false,
};

const ATTESTATION_KEYS: readonly (keyof SandboxAttestation)[] = [
  'readonlyRootFs',
  'noHostMounts',
  'egressControlled',
  'noDockerSocket',
  'nonRoot',
  'noPrivileged',
  'noCapAdd',
  'capDropAll',
  'noNewPrivs',
];

/** The daemon socket paths a bind mount must not reach (DKR-001/DKR-002). */
const DOCKER_SOCKET_PATHS = ['/var/run/docker.sock', '/run/docker.sock'];

/** Delay between `docker inspect` attempts, and the most attempts one container
 *  gets before it counts as never inspected (~5 s). */
const INSPECT_RETRY_MS = 100;
const INSPECT_MAX_ATTEMPTS = 50;

function prop(obj: unknown, key: string): unknown {
  return typeof obj === 'object' && obj !== null ? Reflect.get(obj, key) : undefined;
}

function stringList(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null;
}

/** True when a bind mount's host `source` is a docker socket or any directory above one. */
function reachesDockerSocket(source: string): boolean {
  const sources = new Set([resolvePath(source), realPathOrLexical(resolvePath(source))]);
  for (const socket of DOCKER_SOCKET_PATHS) {
    for (const target of new Set([socket, realPathOrLexical(socket)])) {
      for (const src of sources) if (isUnderPath(target, src)) return true;
    }
  }
  return false;
}

/**
 * The `SandboxAttestation` of one container, read from its `docker inspect`
 * output (DKR-001). A property is `true` only when the inspect output shows
 * it; a missing, malformed or ambiguous field is `false` — unproven, which
 * `isStrictAttestation` (packages/types/src/sandbox.ts) treats as not strict.
 * `nonRoot` needs a numeric, non-zero uid in `Config.User`: an empty value is
 * the image's own USER and a name is resolved inside the image, neither of
 * which inspect reports.
 */
export function attestationFromInspect(raw: unknown): SandboxAttestation {
  const c = Array.isArray(raw) ? raw[0] : raw;
  const host = prop(c, 'HostConfig');
  const user = prop(prop(c, 'Config'), 'User');
  const uid = typeof user === 'string' ? (user.split(':')[0] ?? '') : '';
  const capAdd = prop(host, 'CapAdd');
  const capDrop = stringList(prop(host, 'CapDrop'));
  const securityOpt = stringList(prop(host, 'SecurityOpt'));
  const mounts = prop(c, 'Mounts');
  const mountList = Array.isArray(mounts) ? mounts : null;
  const sources = mountList?.map((m) => prop(m, 'Source'));
  return {
    readonlyRootFs: prop(host, 'ReadonlyRootfs') === true,
    noHostMounts:
      mountList?.every((m) => prop(m, 'Type') === 'tmpfs' || prop(m, 'Type') === 'volume') ?? false,
    egressControlled: prop(host, 'NetworkMode') === 'none',
    noDockerSocket:
      sources?.every((src) => typeof src === 'string' && !reachesDockerSocket(src)) ?? false,
    nonRoot: /^\d+$/.test(uid) && Number(uid) !== 0,
    noPrivileged: prop(host, 'Privileged') === false,
    noCapAdd: capAdd === null || (Array.isArray(capAdd) && capAdd.length === 0),
    capDropAll: capDrop?.some((cap) => ['ALL', 'CAP_ALL'].includes(cap.toUpperCase())) ?? false,
    noNewPrivs: securityOpt?.some((o) => /^no-new-privileges([:=]true)?$/.test(o)) ?? false,
  };
}

/** `docker inspect <name>` → parsed JSON, or null when it cannot be read (not
 *  yet created, already removed, no daemon). */
function defaultInspectContainer(name: string): Promise<unknown> {
  return new Promise<unknown>((resolve) => {
    try {
      // best-effort: attestation read; null leaves every property unproven (DKR-001)
      const child = spawn('docker', ['inspect', name], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout?.on('data', (b: Buffer) => {
        out += b.toString('utf-8');
      });
      child.on('close', (code) => {
        if (code !== 0) return resolve(null);
        try {
          resolve(JSON.parse(out));
        } catch {
          resolve(null);
        }
      });
      child.on('error', () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

/** Longest `docker image inspect` is allowed to run before the answer is 'unknown'. */
const IMAGE_INSPECT_TIMEOUT_MS = 10_000;

export type ImagePresence = 'present' | 'missing' | 'unknown';

/**
 * Is `ref` in the local Docker cache of the host running Ethos? `missing` only
 * for a non-zero exit whose stderr says `No such image`; every other outcome
 * (daemon down, timeout, odd stderr, spawn failure) is `unknown`, which never
 * blocks a run (plan D7). Read-only: `docker image inspect` mutates nothing.
 */
export function inspectDockerImage(ref: string): Promise<ImagePresence> {
  return new Promise<ImagePresence>((resolve) => {
    let settled = false;
    const done = (v: ImagePresence) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child: ChildProcess | undefined;
    const timer = setTimeout(() => {
      child?.kill();
      done('unknown');
    }, IMAGE_INSPECT_TIMEOUT_MS);
    try {
      child = spawn('docker', ['image', 'inspect', '--format', '{{.Id}}', ref], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      child.stderr?.on('data', (b: Buffer) => {
        err = (err + b.toString('utf-8')).slice(0, DOCKER_RUN_STDERR_READ_MAX);
      });
      child.on('close', (code) => {
        if (code === 0) return done('present');
        done(/No such image/i.test(err) ? 'missing' : 'unknown');
      });
      child.on('error', () => done('unknown'));
    } catch {
      done('unknown');
    }
  });
}

/** Longest `docker pull` may run (plan actionable-failures §4.8). */
const IMAGE_PULL_TIMEOUT_MS = 10 * 60_000;

/**
 * `docker pull <ref>` on the host that runs Ethos, for `apply_remedy` (plan §4.8). Digest-pinned refs
 * only: an unpinned ref is refused before any process spawns. Streams each output line to
 * `onProgress`, honours `signal`, and is capped at 10 minutes. Never throws: failure is
 * `{ ok: false, output }` carrying the (capped) stderr, so the tool can show why.
 */
export function pullDockerImage(
  ref: string,
  io: { signal?: AbortSignal; onProgress?: (line: string) => void } = {},
): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    if (!ref.includes('@sha256:') || ref.startsWith('-')) {
      resolve({
        ok: false,
        output: `Refusing to pull ${ref}: it is not a digest-pinned image reference.`,
      });
      return;
    }
    let settled = false;
    let child: ChildProcess | undefined;
    let out = '';
    const finish = (ok: boolean, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      io.signal?.removeEventListener('abort', onAbort);
      resolve({ ok, output: `${out}${extra}`.trim().slice(-DOCKER_RUN_STDERR_MAX) });
    };
    const onAbort = () => {
      child?.kill();
      finish(false, '\npull aborted');
    };
    const timer = setTimeout(() => {
      child?.kill();
      finish(false, '\npull timed out');
    }, IMAGE_PULL_TIMEOUT_MS);
    if (io.signal?.aborted) {
      onAbort();
      return;
    }
    io.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      child = spawn('docker', ['pull', '--', ref], { stdio: ['ignore', 'pipe', 'pipe'] });
      let pending = '';
      const take = (b: Buffer) => {
        const text = b.toString('utf-8');
        out = (out + text).slice(-DOCKER_RUN_STDERR_READ_MAX);
        pending += text;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        for (const l of lines) if (l.trim() !== '') io.onProgress?.(l.trim());
      };
      child.stdout?.on('data', take);
      child.stderr?.on('data', take);
      child.on('close', (code) => {
        if (pending.trim() !== '') io.onProgress?.(pending.trim());
        finish(code === 0);
      });
      child.on('error', (e) => finish(false, e.message));
    } catch (e) {
      finish(false, e instanceof Error ? e.message : String(e));
    }
  });
}

/** Longest `docker info` is allowed to run before the probe gives up. */
const DOCKER_INFO_TIMEOUT_MS = 10_000;

/**
 * Run `docker info` and keep its stderr (plan actionable-failures D13 / K4), so `diagnose` can say
 * WHY the daemon is unreachable (stopped, socket permission, no CLI) instead of only that it is.
 * Read-only: one `docker info`, nothing else. Never throws; stderr is capped.
 */
export function probeDockerInfo(): Promise<{ ok: boolean; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess | undefined;
    let err = '';
    const done = (ok: boolean, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stderr: `${err}${extra}`.trim().slice(0, DOCKER_RUN_STDERR_MAX) });
    };
    const timer = setTimeout(() => {
      child?.kill();
      done(false, ' (docker info timed out)');
    }, DOCKER_INFO_TIMEOUT_MS);
    try {
      child = spawn('docker', ['info'], { stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr?.on('data', (b: Buffer) => {
        err = (err + b.toString('utf-8')).slice(0, DOCKER_RUN_STDERR_READ_MAX);
      });
      child.on('close', (code) => done(code === 0));
      child.on('error', (e) => done(false, e.message));
    } catch (e) {
      done(false, e instanceof Error ? e.message : String(e));
    }
  });
}

function defaultDockerInfoCheck(): Promise<boolean> {
  return probeDockerInfo().then((r) => r.ok);
}

/**
 * Persistent docker-exec shell. One serialized command at a time (the queue in
 * `exec`). Each command is bracketed by a per-command sentinel emitted on BOTH
 * stdout and stderr (Lane C2): the stderr sentinel bounds that command's stderr
 * so it never bleeds into the next command's exec, and `runOne` declares the
 * command done only once both sentinels have arrived — making per-command
 * stderr ordering deterministic relative to completion. The stdout sentinel
 * also carries `$?`, which is surfaced as a terminal `{ stream: 'exit', code }`
 * chunk.
 */
class DockerPersistentSession implements ExecSession {
  readonly personalityId: string;
  private readonly backend: DockerExecutionBackend;
  private readonly config: ExecutionBackendConfig;
  private container: string | null = null;
  private shell: ChildProcess | null = null;
  private started = false;
  private disposed = false;
  private starting: Promise<void> | null = null;
  // serialize execs on the single persistent shell — one command at a time
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    backend: DockerExecutionBackend,
    personalityId: string,
    config: ExecutionBackendConfig,
  ) {
    this.backend = backend;
    this.personalityId = personalityId;
    this.config = config;
  }

  private async start(opts: ExecOpts): Promise<void> {
    if (this.started) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const image = this.config.images?.default ?? '';
      if (!image) throw new MissingDockerImageError();
      if (!(await this.backend.isAvailable())) throw new DockerUnavailableError();
      // Order matters: digest check, then image preflight, then the disk-quota
      // probe, then mounts. The probe's `docker create` must never run (or
      // pull) for an image that is missing. Pinned by __tests__/image-preflight.test.ts.
      assertDigestPinned(image);
      await this.backend.preflightImage(image);
      const memoryMb = this.config.memoryMb ?? 256;
      const diskMb = await this.backend.resolveDiskQuotaMb();
      const containerName = `ethos-sandbox-sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const info = userInfo();
      const mounts = opts.personality ? this.backend.mountsFor(opts.personality) : [];
      const args = buildKeepAliveArgs({
        image,
        containerName,
        memoryMb,
        ...(this.config.cpu !== undefined ? { cpu: this.config.cpu } : {}),
        ...(diskMb !== undefined ? { diskMb } : {}),
        networkMode: resolveNetworkMode(opts.personality),
        uid: info.uid,
        gid: info.gid,
        mounts,
        tmpfs: scratchTmpfsFor(mounts),
        cwd: opts.cwd,
      });
      await new Promise<void>((resolve, reject) => {
        const run = spawn('docker', args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        run.stderr?.on('data', (b: Buffer) => {
          stderr = (stderr + b.toString('utf-8')).slice(0, DOCKER_RUN_STDERR_READ_MAX);
        });
        run.on('close', (code, signal) => {
          if (code === 0) return resolve();
          // A failed `docker run -d` can leave a created container behind.
          // best-effort: cleanup of a container that may not exist
          spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
          reject(
            /No such image|Unable to find image/i.test(stderr)
              ? new DockerImageNotPulledError(image)
              : new DockerRunError(code, stderr, signal),
          );
        });
        run.on('error', reject);
      });
      this.container = containerName;
      this.backend.observeContainer(containerName, () => !this.disposed);
      this.shell = spawn('docker', ['exec', '-i', containerName, 'bash'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.started = true;
    })();
    try {
      await this.starting;
    } finally {
      this.starting = null;
    }
  }

  exec(cmd: string, opts: ExecOpts = {}): AsyncIterable<ExecChunk> {
    const self = this;
    async function* gen(): AsyncIterable<ExecChunk> {
      await self.start(opts);
      // serialize: chain onto the queue so only one command runs at a time
      let release: () => void = () => {};
      const prev = self.queue;
      self.queue = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      // Read the shell AFTER the queue: the command before this one may have
      // replaced it (recycleShell below).
      const shell = self.shell;
      if (!shell?.stdin || !shell.stdout) {
        release();
        throw new DockerUnavailableError();
      }
      // UBP-040 — a command that did not run to its sentinel (timeout, abort,
      // byte ceiling, or a consumer that stopped iterating) is still running in
      // the shared bash, or that bash is dead. Reusing it would queue the next
      // command behind the stuck one and hand it the stuck one's late output.
      let settled = false;
      try {
        // F4 — kill the in-container process when the byte ceiling trips, so a
        // runaway command in a persistent session is actually stopped, not just
        // truncated on the host side (the previous no-op callback left the
        // flooding command running in the container). `stop('SIGKILL')`
        // broadcasts to the session container's user processes; the session is
        // dedicated to one logical workload, so a broadcast is the correct
        // "stop this" semantics (mirroring the one-shot path's killContainer).
        let ceilingHit = false;
        yield* withByteCeiling(self.runOne(shell, cmd, opts), MAX_EXEC_OUTPUT_BYTES, () => {
          ceilingHit = true;
          void self.stop('SIGKILL');
        });
        settled = !ceilingHit;
      } finally {
        // The next exec waits in the queue until the fresh shell is up, while
        // this one's error reaches its caller now.
        if (settled) release();
        else void self.recycleShell().finally(release);
      }
    }
    return gen();
  }

  private async *runOne(
    shell: ChildProcess,
    cmd: string,
    opts: ExecOpts,
  ): AsyncIterable<ExecChunk> {
    const sentinel = `__ETHOS_EOT_${Math.random().toString(36).slice(2)}__`;
    const chunks: ExecChunk[] = [];
    // Each stream's sentinel marks its end-of-command boundary. The command is
    // `done` only once BOTH have arrived, so a command's stderr is fully drained
    // (and bounded to this command) before the exec completes.
    let stdoutSeen = false;
    let stderrSeen = false;
    let error: Error | null = null;
    let resolveNext: (() => void) | null = null;
    let stdoutBuf = '';
    let stderrBuf = '';
    // Exit code parsed from the digits following the stdout sentinel.
    let exitCode: number | null = null;

    const settled = () => stdoutSeen && stderrSeen;

    const onStdout = (b: Buffer) => {
      stdoutBuf += b.toString('utf-8');
      const idx = stdoutBuf.indexOf(sentinel);
      if (idx >= 0) {
        let pre = stdoutBuf.slice(0, idx);
        if (pre.endsWith('\n')) pre = pre.slice(0, -1);
        if (pre.length > 0) chunks.push({ stream: 'stdout', data: pre });
        // After the sentinel: `<code>\n`. Wait for the trailing newline so the
        // digits are complete even when split across socket reads.
        const after = stdoutBuf.slice(idx + sentinel.length);
        const nl = after.indexOf('\n');
        if (nl >= 0) {
          const parsed = Number.parseInt(after.slice(0, nl), 10);
          exitCode = Number.isNaN(parsed) ? -1 : parsed;
          stdoutSeen = true;
          stdoutBuf = '';
        }
        // else: sentinel arrived but code digits not yet; keep buffering.
      } else {
        const safe = stdoutBuf.length - sentinel.length;
        if (safe > 0) {
          chunks.push({ stream: 'stdout', data: stdoutBuf.slice(0, safe) });
          stdoutBuf = stdoutBuf.slice(safe);
        }
      }
      resolveNext?.();
    };
    const onStderr = (b: Buffer) => {
      stderrBuf += b.toString('utf-8');
      const idx = stderrBuf.indexOf(sentinel);
      if (idx >= 0) {
        let pre = stderrBuf.slice(0, idx);
        if (pre.endsWith('\n')) pre = pre.slice(0, -1);
        if (pre.length > 0) chunks.push({ stream: 'stderr', data: pre });
        stderrSeen = true;
        stderrBuf = '';
      } else {
        const safe = stderrBuf.length - sentinel.length;
        if (safe > 0) {
          chunks.push({ stream: 'stderr', data: stderrBuf.slice(0, safe) });
          stderrBuf = stderrBuf.slice(safe);
        }
      }
      resolveNext?.();
    };
    shell.stdout?.on('data', onStdout);
    shell.stderr?.on('data', onStderr);

    const timeoutMs = opts.timeoutMs ?? 30000;
    const timer = setTimeout(() => {
      error = new ExecTimeoutError();
      stdoutSeen = true;
      stderrSeen = true;
      resolveNext?.();
    }, timeoutMs);
    const signal = opts.signal;
    const onAbort = () => {
      error = new ExecAbortedError();
      stdoutSeen = true;
      stderrSeen = true;
      resolveNext?.();
    };
    if (signal) {
      if (signal.aborted) {
        error = new ExecAbortedError();
        stdoutSeen = true;
        stderrSeen = true;
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    // Run the command, capture `$?`, then emit the stderr sentinel BEFORE the
    // stdout sentinel (same shell, sequential writes) so this command's stderr
    // boundary is flushed ahead of the stdout completion marker. The stdout
    // sentinel carries the exit code.
    shell.stdin?.write(
      `${cmd}\n__ethos_rc=$?\nprintf '\\n%s\\n' "${sentinel}" 1>&2\nprintf '\\n%s%d\\n' "${sentinel}" "$__ethos_rc"\n`,
      'utf-8',
    );

    try {
      while (true) {
        while (chunks.length > 0) {
          const c = chunks.shift();
          if (c) yield c;
        }
        if (error) throw error;
        if (settled()) {
          while (chunks.length > 0) {
            const c = chunks.shift();
            if (c) yield c;
          }
          yield { stream: 'exit', code: exitCode ?? -1 };
          break;
        }
        await new Promise<void>((r) => {
          resolveNext = r;
        });
      }
    } finally {
      clearTimeout(timer);
      shell.stdout?.off('data', onStdout);
      shell.stderr?.off('data', onStderr);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Signal the in-container process(es) (Lane C2). The container runs as a
   * non-root user in its own PID namespace; `kill -<sig> -1` broadcasts to every
   * process the user owns (the exec'd command and its children) without touching
   * the host. The session container is dedicated to one logical workload, so a
   * broadcast is the correct "stop this process" semantics. Best-effort: a
   * not-yet-started or already-gone container is a no-op, not an error.
   */
  async stop(signal: 'SIGTERM' | 'SIGKILL'): Promise<void> {
    const name = this.container;
    if (!name) return;
    const sig = signal === 'SIGKILL' ? 'KILL' : 'TERM';
    await new Promise<void>((resolve) => {
      // best-effort: stop broadcast; a gone container is a no-op, not an error
      const p = spawn('docker', ['exec', name, 'sh', '-c', `kill -${sig} -1 2>/dev/null || true`], {
        stdio: 'ignore',
      });
      p.on('close', () => resolve());
      p.on('error', () => resolve());
    });
  }

  /**
   * Replace a poisoned shell (UBP-040): kill everything the session user runs
   * in the container — the stuck command and the bash running it — then
   * attach a new `docker exec -i … bash` to the same container. Shell state
   * (cwd, exported vars) does not survive; a command that had to be killed has
   * already left it undefined. Pinned by `__tests__/session-recovery.test.ts`.
   */
  private async recycleShell(): Promise<void> {
    const old = this.shell;
    this.shell = null;
    await this.stop('SIGKILL');
    try {
      old?.stdin?.end();
    } catch {
      // the old shell's stdin may already be closed — it is being discarded
    }
    old?.kill('SIGKILL');
    const name = this.container;
    if (this.disposed || !name) return;
    this.shell = spawn('docker', ['exec', '-i', name, 'bash'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.shell?.stdin?.end();
    } catch {
      /* shell may already be closed */
    }
    this.shell?.kill('SIGKILL');
    const name = this.container;
    if (name) {
      // best-effort: dispose removes the container; a failure leaves nothing to report to
      spawn('docker', ['rm', '-f', name], { stdio: 'ignore' });
    }
  }
}

export class DockerExecutionBackend implements ExecutionBackend {
  readonly name = 'docker';
  private readonly config: ExecutionBackendConfig;
  private readonly checkAvailable: () => Promise<boolean>;
  private readonly logger: Logger;
  private readonly checkStorageDriver: () => Promise<StorageDriverInfo | null>;
  private readonly probeQuota: (image: string, diskMb: number) => Promise<boolean>;
  /** Memoised so the `docker info` lookup — and the create/rm probe behind it
   *  — run at most once per backend. */
  private diskQuota: Promise<number | undefined> | null = null;
  private readonly inspectContainer: (name: string) => Promise<unknown>;
  /** AND of the attestation of every container inspected so far (DKR-001). */
  private observed: SandboxAttestation | null = null;
  /** Containers started whose inspection has not settled yet. */
  private pendingInspections = 0;
  /** Set once a container ran that no inspection could read. */
  private uninspectedContainer = false;
  /** Whether host paths are case-insensitive (see `defaultHostFoldsCase`). */
  private readonly hostFoldsCase: () => boolean;
  /** Mounts `mountsFor` already warned it downgraded to ro (verification round G4). */
  private readonly warnedReadOnlyMounts = new Set<string>();
  private readonly inspectImage: (ref: string) => Promise<ImagePresence>;
  /** Refs inspected as `present`. Only `present` is memoised: a `missing` or
   *  `unknown` answer must be re-asked, since the operator may pull next. */
  private readonly presentImages = new Set<string>();

  constructor(
    ctx: { config: ExecutionBackendConfig; secrets: SecretsResolver; logger: Logger },
    checkAvailable?: () => Promise<boolean>,
    checkStorageDriver?: () => Promise<StorageDriverInfo | null>,
    probeQuota?: (image: string, diskMb: number) => Promise<boolean>,
    inspectContainer?: (name: string) => Promise<unknown>,
    hostFoldsCase?: () => boolean,
    inspectImage?: (ref: string) => Promise<ImagePresence>,
  ) {
    this.config = ctx.config;
    this.hostFoldsCase = hostFoldsCase ?? defaultHostFoldsCase;
    this.checkAvailable = checkAvailable ?? defaultDockerInfoCheck;
    this.logger = ctx.logger;
    this.checkStorageDriver = checkStorageDriver ?? defaultStorageDriverCheck;
    this.probeQuota = probeQuota ?? defaultQuotaProbe;
    this.inspectContainer = inspectContainer ?? defaultInspectContainer;
    this.inspectImage = inspectImage ?? inspectDockerImage;
  }

  /**
   * Refuse BEFORE `docker run` when `ref` is not in the host's local cache
   * (plan §4.2). Only an explicit `missing` throws; `unknown` proceeds so a
   * flaky inspect never becomes a false "not pulled" (D7). Called by
   * `exec` and `DockerPersistentSession.start`.
   */
  async preflightImage(ref: string): Promise<void> {
    if (this.presentImages.has(ref)) return;
    const presence = await this.inspectImage(ref);
    if (presence === 'present') this.presentImages.add(ref);
    else if (presence === 'missing') throw new DockerImageNotPulledError(ref);
  }

  /**
   * `execution.docker.diskMb`, or `undefined` when the daemon's storage layer
   * cannot be PROVEN to enforce it. Best-effort by contract: a driver that
   * would reject `--storage-opt size=` — and so fail EVERY container create —
   * warns once through the injected logger and containers start without the
   * quota rather than failing outright.
   *
   * Drivers that enforce size natively are taken at their word. overlay2 on
   * xfs is the ambiguous case — it needs `pquota`, which `docker info` never
   * reports — so it is settled by one throwaway `docker create`/`docker rm`.
   * overlay2 on anything else, and every other driver, skip without probing.
   */
  async resolveDiskQuotaMb(): Promise<number | undefined> {
    const diskMb = this.config.diskMb;
    if (diskMb === undefined) return undefined;
    this.diskQuota ??= (async () => {
      const info = await this.checkStorageDriver();
      if (info !== null && DISK_QUOTA_DRIVERS.has(info.driver)) return diskMb;
      if (info !== null && needsQuotaProbe(info)) {
        // `.catch` because an errored probe must never break a sandbox run:
        // any failure to prove support means the flag is not emitted.
        const proven = await this.probeQuota(this.config.images?.default ?? '', diskMb).catch(
          () => false,
        );
        if (proven) return diskMb;
        this.logger.warn(
          `execution.docker.diskMb ignored: docker would not accept --storage-opt size on ${info.driver} on ${info.backingFilesystem} — xfs project quotas (pquota) are not enabled`,
        );
        return undefined;
      }
      const what =
        info === null
          ? 'unknown'
          : `${info.driver}${info.backingFilesystem ? ` on ${info.backingFilesystem}` : ''}`;
      this.logger.warn(
        `execution.docker.diskMb ignored: docker storage driver "${what}" cannot enforce --storage-opt size`,
      );
      return undefined;
    })();
    return this.diskQuota;
  }

  isAvailable(): Promise<boolean> {
    return this.checkAvailable();
  }

  // Image convention: resolve from config.images[runtime]; runtime defaults to
  // 'default', which `execution.docker.image` sets (createExecutionRouting).
  // The image is checked BEFORE the daemon: a missing key is a config fact the
  // operator can fix, and it must not hide behind "Docker is not available".
  async *exec(cmd: string, opts: ExecOpts): AsyncIterable<ExecChunk> {
    const image = this.config.images?.default ?? '';
    if (!image) throw new MissingDockerImageError();
    if (!(await this.checkAvailable())) throw new DockerUnavailableError();

    // Order matters (see DockerPersistentSession.start): digest check, image
    // preflight, disk-quota probe, mounts.
    assertDigestPinned(image);
    await this.preflightImage(image);
    const memoryMb = this.config.memoryMb ?? 256;
    const diskMb = await this.resolveDiskQuotaMb();
    const containerName = `ethos-sandbox-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const info = userInfo();
    const mounts = opts.personality ? this.mountsFor(opts.personality) : [];
    const args = buildDockerArgs({
      image,
      cmd,
      containerName,
      memoryMb,
      ...(this.config.cpu !== undefined ? { cpu: this.config.cpu } : {}),
      ...(diskMb !== undefined ? { diskMb } : {}),
      networkMode: resolveNetworkMode(opts.personality),
      uid: info.uid,
      gid: info.gid,
      stdin: opts.stdin !== undefined || opts.rpc !== undefined,
      env: opts.env,
      mounts,
      tmpfs: scratchTmpfsFor(mounts),
      cwd: opts.cwd,
    });
    const killContainer = () => {
      // best-effort: kill then remove on abort/ceiling; the exec already failed for its own reason
      spawn('docker', ['kill', containerName], { stdio: 'ignore' }).on('close', () => {
        // best-effort: see above
        spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
      });
    };
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let running = true;
    child.on('close', () => {
      running = false;
    });
    child.on('error', () => {
      running = false;
    });
    this.observeContainer(containerName, () => running);
    yield* withByteCeiling(
      streamChild(child, opts, killContainer),
      MAX_EXEC_OUTPUT_BYTES,
      killContainer,
    );
  }

  spawnSession(personalityId: string): ExecSession {
    return new DockerPersistentSession(this, personalityId, this.config);
  }

  /**
   * Derive the container's host-mount set mechanically from `fs_reach`
   * (review d). `read[]` → ro, `write[]` → rw, with `hostPath === containerPath`
   * (the resolved host path is bound at the same path inside the container).
   * Substitutions are resolved first. When `fs_reach` is unset the SAME defaults
   * as ScopedStorage apply: read=[ownDir, ${ethosHome}/skills/, cwd],
   * write=[ownDir, cwd] where ownDir=${ethosHome}/personalities/<id>/.
   *
   * Refuses the built-in critical denylist unconditionally (review A2). Nested
   * ro-parent / rw-child mounts are BOTH kept — the child shadows the parent in
   * its subtree (review A7). When the SAME exact path appears as both ro and
   * rw, rw wins: write access subsumes read, so the path is mounted rw. (This
   * is also why the default scope — which lists ownDir/cwd in both read and
   * write — resolves cleanly to rw for those roots.)
   *
   * The personality's own DEFINITION is mounted read-only (reach-and-containment
   * 3a, the OS-layer half of `writeDeny`): when any rw mount is `ownDir` or an
   * ancestor of it, `ownDir` itself gains a `ro` mount and its asset folder
   * `ownDir/files` a `rw` one. The nested-mount rule above makes that
   * ro-dir-with-rw-child layout well defined, and a DIRECTORY ro mount also
   * blocks CREATING a missing `mcp.yaml`, which per-file mounts could not. A
   * rw mount AT or BELOW a `writeDeny` entry (a declared `ownDir/skills/`) is
   * downgraded to `ro`. The consequence is that a direct container write to
   * `ownDir/MEMORY.md` fails with EROFS, loudly — the memory provider writes
   * it host-side, never through the container.
   *
   * EVERY other personality's definition, and `learning/`, get the same
   * treatment (plan personality-memory-boundary G2-pre B, the OS-layer half of
   * the storage-fs definition floor and the `learning` deny): when a rw mount
   * is `${ethosHome}/personalities` or an ancestor of it, that directory gains
   * a `ro` mount — so no container can edit another personality's
   * `toolset.yaml` or create `personalities/<new>/toolset.yaml` — and the
   * caller's own `files/` stays rw through the rule above; when a rw mount
   * covers `${ethosHome}/learning`, `learning` gains a `ro` mount — and so do
   * the global `skills/` and `commands/` (verification round F7). A rw mount
   * AT another personality's directory, at or below any definition entry, or
   * below `learning` is downgraded to `ro`. Every state dir is judged — this
   * backend's `ethosHome`, `~/.ethos` and `ETHOS_STATE_DIR`, each with its
   * realpath (verification round F12) — though under a state dir other than
   * `ethosHome` a guard that does not exist on the host is not mounted.
   * `ensureFsReachDirs` (packages/wiring/src/fs-reach-dirs.ts) pre-creates
   * `learning`, `skills` and `commands` under `ethosHome` in that case so
   * Docker never auto-creates them as root.
   * LIMITATION: `ro` is not "not mounted" — `learning/` and other personalities'
   * directories stay READABLE inside the container, as the state-dir deny
   * entries (`keys.json`, `sessions.db`, …) already do under a reach that
   * covers the state dir; the Storage-side read deny does not reach a shell.
   * Other personalities' `files/` folders are read-only in that case too.
   *
   * A rw mount that IS a state dir or contains one is itself downgraded to
   * `ro` on every host (verification round G4) — the guards above name only
   * the definition entries, and the rest of the state dir (operator config and
   * policy, `scripts/`, `plugins/`, `cron/`, `teams/`) must not be writable
   * from a container shell either; the caller's own `files/` keeps its rw
   * mount. Each mount is judged by its lexical path and its realpath, so a
   * symlink to a folder holding a state dir is downgraded too (verification
   * round H4). A path spelled through macOS's `/.vol`, `/.resolve` or
   * `/.nofollow` is refused outright (verification round G3).
   */
  mountsFor(p: PersonalityConfig): MountSpec[] {
    const ethosHome = this.config.substitutionVars?.ethosHome ?? join(homedir(), '.ethos');
    const cwd = this.config.substitutionVars?.cwd ?? process.cwd();
    const vars: FsReachVars = { ethosHome, self: p.id, cwd };
    // ONE derivation, shared with ScopedStorage — see the import note above.
    const { read: readPaths, write: writePaths } = deriveFsReachPaths(p, vars);

    const byPath = new Map<string, MountSpec>();
    const add = (rawPath: string, mode: 'ro' | 'rw'): void => {
      const hostPath = resolvePath(rawPath);
      // F5 — follow symlinks before the denylist so a path that links into a
      // forbidden target (docker.sock, /proc, …) is caught, not just literal
      // forbidden paths. Both the lexical path and its real target are checked.
      const realPath = realPathOrLexical(hostPath);
      // verification round G3 — a macOS `/.vol`, `/.resolve` or `/.nofollow`
      // spelling binds a host file no floor below can judge by its path.
      if (
        isForbiddenMount(hostPath) ||
        isForbiddenMount(realPath) ||
        isUnmappablePathAlias(hostPath) ||
        isMacNoFollowPath(hostPath) ||
        isUnmappablePathAlias(realPath)
      ) {
        throw new ForbiddenMountError(hostPath);
      }
      // F2 — enforce the constitution's allow-roots / denied-prefixes against the
      // ACTUAL derived host path (and its symlink target), including the defaults
      // a no-fs_reach personality gets. The built-in denylist above still applies
      // unconditionally on top.
      checkConstitutionMount(hostPath, this.config.constitution, vars);
      if (realPath !== hostPath) checkConstitutionMount(realPath, this.config.constitution, vars);
      const existing = byPath.get(hostPath);
      // rw wins: write access subsumes read. Dedups identical (path, mode) too.
      if (existing && (existing.mode === 'rw' || mode === 'ro')) return;
      byPath.set(hostPath, { hostPath, containerPath: hostPath, mode });
    };

    // Add writes first so the rw mode is established before any ro of the same
    // path is seen; the rw-wins guard above then keeps rw regardless of order.
    for (const path of writePaths) add(path, 'rw');
    for (const path of readPaths) add(path, 'ro');

    const within = (child: string, parent: string): boolean =>
      child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
    // Deny-side containment, case- and normalization-folded (`foldForDeny`,
    // @ethosagent/types): on a case-insensitive host `~/.ETHOS/learning` IS
    // `~/.ethos/learning`. Used only to decide what becomes read-only, never
    // to grant a rw mount (verification round A1/A6).
    const withinFolded = (child: string, parent: string): boolean =>
      within(foldForDeny(child), foldForDeny(parent));
    const writeDeny = personalityWriteDeny(ethosHome, p.id).map((d) => resolvePath(d));
    // Every state dir — this backend's `ethosHome` (wiring's `dataDir`),
    // `~/.ethos` and `ETHOS_STATE_DIR` (`defaultEthosStateDirs`, the set the
    // storage floors use; verification round F12) — by its lexical name AND
    // its realpath: Docker binds the real directory, so a rw mount reaching
    // `~/dot/ethos` must be judged against the real state dir too when
    // `~/.ethos` is a symlink to it.
    const ownHomes = [
      ...new Set([resolvePath(ethosHome), realPathOrLexical(resolvePath(ethosHome))]),
    ];
    const homes = [
      ...new Set(
        [resolvePath(ethosHome), ...defaultEthosStateDirs()].flatMap((h) => [
          h,
          realPathOrLexical(h),
        ]),
      ),
    ];
    const ownDir = resolvePath(join(ethosHome, 'personalities', p.id));
    const ownDirs = spellings(ownDir);
    // G2-pre B — a rw mount AT another personality's directory, at or below
    // ANY personality's definition entry, or at or below `learning`. Judged by
    // the mount's lexical path AND its realpath (`spellings`): Docker binds
    // the real directory, so a rw mount that is a symlink into the state dir
    // is floored like the directory it names (verification round H4).
    const floored = (path: string): boolean =>
      spellings(path).some(
        (s) =>
          writeDeny.some((deny) => withinFolded(s, deny)) ||
          isPersonalityDefinitionPath(s, homes) ||
          homes.some(
            (h) =>
              // `!ownDirs.includes(s)` is exact on purpose: a case variant of
              // the caller's own directory is floored, never exempted.
              (!ownDirs.includes(s) &&
                foldForDeny(dirname(s)) === foldForDeny(join(h, 'personalities'))) ||
              withinFolded(s, join(h, 'learning')),
          ),
      );
    for (const [path, mount] of byPath) {
      if (mount.mode === 'rw' && floored(path)) {
        byPath.set(path, { ...mount, mode: 'ro' });
      }
    }
    const coveredRw = (dir: string): boolean =>
      [...byPath.values()].some(
        (m) => m.mode === 'rw' && spellings(m.hostPath).some((s) => withinFolded(dir, s)),
      );
    // Judged BEFORE `personalities/` turns ro, and EXACTLY (not folded): the
    // caller's rw `files/` below is a grant, so it follows only a rw mount
    // that really covers `ownDir` on every host. A declared rw
    // `${ETHOS_HOME}/personalities/` still earns the caller its rw `files/`.
    const coversOwnDir = [...byPath.values()].some(
      (m) => m.mode === 'rw' && within(ownDir, m.hostPath),
    );
    const guards: string[] = [];
    for (const h of homes) {
      // `skills/` and `commands/` are the global definition entries
      // (`STATE_DIR_DEFINITION_ENTRIES`, @ethosagent/types; verification round F7).
      const stateGuards = ['personalities', 'learning', 'skills', 'commands'];
      for (const guard of stateGuards.map((entry) => join(h, entry))) {
        if (!coveredRw(guard)) continue;
        // `ensureFsReachDirs` pre-creates the guards under this backend's own
        // state dir; under another one a missing guard is skipped rather than
        // bound, because Docker would create the bind source as root.
        if (!ownHomes.includes(h) && !hostPathExists(guard)) continue;
        byPath.set(guard, { hostPath: guard, containerPath: guard, mode: 'ro' });
        guards.push(guard);
      }
    }
    if (coversOwnDir) {
      byPath.set(ownDir, { hostPath: ownDir, containerPath: ownDir, mode: 'ro' });
      guards.push(ownDir);
    }
    // verification round G4 — on EVERY host, a rw mount that is a state dir
    // or contains one is downgraded to ro. The ro guards above cover only the
    // definition, `learning/`, `skills/` and `commands/`; under a rw state
    // dir everything else there — `config.yaml`, `constitution.yaml`,
    // `evolve-config.json`, `allowlist.json`, `mcp.json`, `scripts/`,
    // `plugins/`, `keys.json`, `cron/jobs.json`, `teams/` — would stay
    // writable from a shell in the container, which Storage's floors never see.
    //
    // verification round A6 — a ro guard nested in a rw mount holds only for
    // the exact spelling of the path between them: on a case-insensitive host
    // (macOS/Windows Docker Desktop shares) `<rw>/.ETHOS/personalities/…`
    // walks the rw parent to the same host file and never meets the ro mount.
    // There, a rw mount that strictly contains a guard (or is a case variant
    // of one) is downgraded to ro as well.
    //
    // The caller's own `files/` is added after, so it stays rw. Each
    // downgraded path is logged once per backend. Pinned by the "state dir"
    // and case-insensitive cases in mounts.test.ts.
    const foldsCase = this.hostFoldsCase();
    for (const [path, mount] of byPath) {
      if (mount.mode !== 'rw') continue;
      // By the lexical path AND the realpath (verification round H4): a rw
      // `R/homelink` that links to `R/home` holds `R/home/.ethos` once Docker
      // has followed the link, although no state dir is lexically under it.
      const real = spellings(path);
      const holdsStateDir = homes.some((h) => real.some((s) => withinFolded(h, s)));
      const holdsGuard =
        foldsCase && guards.some((g) => real.some((s) => g !== s && withinFolded(g, s)));
      if (holdsStateDir || holdsGuard) {
        byPath.set(path, { ...mount, mode: 'ro' });
        if (!this.warnedReadOnlyMounts.has(path)) {
          this.warnedReadOnlyMounts.add(path);
          this.logger.warn(
            `docker: rw mount ${path} contains the Ethos state dir; mounted read-only so a shell in the container cannot rewrite operator config, policy or another personality's files`,
          );
        }
      }
    }
    if (coversOwnDir) add(join(ownDir, 'files'), 'rw');
    return [...byPath.values()];
  }

  /**
   * Inspect a container this backend started and fold what it is into
   * `attest()` (DKR-001). Runs in the background: it never gates the exec. A
   * one-shot `--rm` container is only inspectable while it exists, so the
   * inspect is retried until it answers, `isRunning` goes false, or
   * `INSPECT_MAX_ATTEMPTS` run out; a container never read marks the backend's
   * attestation unproven for good.
   */
  observeContainer(name: string, isRunning: () => boolean): void {
    this.pendingInspections += 1;
    void (async () => {
      let attestation: SandboxAttestation | null = null;
      try {
        for (let attempt = 1; attestation === null; attempt++) {
          const raw = await this.inspectContainer(name);
          if (raw !== null) attestation = attestationFromInspect(raw);
          else if (!isRunning() || attempt >= INSPECT_MAX_ATTEMPTS) break;
          else await new Promise((r) => setTimeout(r, INSPECT_RETRY_MS));
        }
      } catch {
        attestation = null;
      }
      if (attestation === null) {
        this.uninspectedContainer = true;
      } else {
        const prev = this.observed;
        const next: SandboxAttestation = { ...attestation };
        if (prev) {
          for (const key of ATTESTATION_KEYS) {
            next[key] = next[key] && prev[key];
          }
        }
        this.observed = next;
      }
      this.pendingInspections -= 1;
    })();
  }

  /**
   * What every container this backend has run actually was, per
   * `docker inspect` (`attestationFromInspect`): a property is `true` only
   * when it held for all of them. Where the backend cannot tell — nothing run
   * yet, an inspection still in flight, or a container it could not inspect —
   * every property is `false` (unproven). Nothing on the composition path
   * reads this yet; see the status note in packages/types/src/sandbox.ts.
   */
  attest(): SandboxAttestation {
    if (this.observed === null || this.pendingInspections > 0 || this.uninspectedContainer) {
      return { ...UNPROVEN };
    }
    return { ...this.observed };
  }

  dispose(): Promise<void> {
    return Promise.resolve();
  }
}
