// Host bind-mount vetting for the docker backends: the forbidden-root denylist, realpath spellings, the docker
// socket containment check and `vetBindMountSource` (used by the personality backend and by goal-verifier's check
// sandbox).
//
// Split out of index.ts to hold the source-size gate; the code is unchanged and index.ts re-exports the public
// names (`ForbiddenMountError`, `isForbiddenMount`, `vetBindMountSource`), so import paths are stable.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve as resolvePath } from 'node:path';
import { defaultEthosStateDirs } from '@ethosagent/core';
import { foldForDeny, isUnmappablePathAlias, type ToolRemedy } from '@ethosagent/types';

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

/**
 * Built-in critical denylist (review A2). These host paths grant container
 * escape (docker socket) or expose the host kernel/devices; `mountsFor`
 * refuses them UNCONDITIONALLY — independent of any constitution. A path is
 * forbidden if its resolved absolute form equals a denied root or is nested
 * under one (e.g. `/proc/self`, `/dev/mem`).
 */
export const FORBIDDEN_MOUNT_ROOTS = [
  '/var/run/docker.sock',
  '/run/docker.sock',
  '/proc',
  '/sys',
  '/dev',
] as const;

/**
 * True when `p` starts with macOS's `/.nofollow` (in any case). The deny fold
 * reads `/.nofollow/<abs>` as `<abs>`, but a bind of it would still bind a
 * path spelled around every floor here (verification round G3).
 */
export function isMacNoFollowPath(p: string): boolean {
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
export function realPathOrLexical(hostPath: string): string {
  try {
    return realpathSync(hostPath);
  } catch {
    return hostPath;
  }
}

/** A host path and its realpath, deduplicated — the two names a bind is judged by. */
export function spellings(hostPath: string): string[] {
  return [...new Set([hostPath, realPathOrLexical(hostPath)])];
}

/** True when `hostPath` exists on the host (it has a realpath). */
export function hostPathExists(hostPath: string): boolean {
  try {
    realpathSync(hostPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Every docker socket path a source must not contain: the fixed forbidden ones, Docker Desktop's
 * `~/.docker/run/docker.sock`, and the unix socket named by the host's `DOCKER_HOST` (rootless,
 * colima). LIMITATION: a daemon reached through a docker CONTEXT (`docker context use`) rather
 * than `DOCKER_HOST`, or a socket at another path, is not known here.
 */
function dockerSocketPaths(): string[] {
  const socks: string[] = FORBIDDEN_MOUNT_ROOTS.filter((r) => r.endsWith('.sock'));
  socks.push(join(homedir(), '.docker', 'run', 'docker.sock'));
  const host = process.env.DOCKER_HOST;
  if (host?.startsWith('unix:///')) socks.push(resolvePath(host.slice('unix://'.length)));
  return socks;
}

/**
 * Vet ONE bind-mount source for a caller that is not a personality backend (the goal-verifier
 * check sandbox). The same checks `mountsFor` applies (F5): the lexical path AND its realpath
 * against the forbidden roots, unmappable macOS aliases (`/.vol`, `/.resolve`, `/.nofollow`).
 * With `denyEthosHome` (default true) the source is also refused when its realpath is, is inside,
 * or CONTAINS a state dir (`ethosHome`, `~/.ethos`, `ETHOS_STATE_DIR`, each with its realpath):
 * a container that sees a state dir reads `goals.db`, `keys.json` and the lock store.
 * Throws {@link ForbiddenMountError}. Pinned by __tests__/vet-mount.test.ts.
 */
export function vetBindMountSource(
  hostPath: string,
  opts: { ethosHome?: string; denyEthosHome?: boolean } = {},
): void {
  const lexical = resolvePath(hostPath);
  const real = realPathOrLexical(lexical);
  if (
    isForbiddenMount(lexical) ||
    isForbiddenMount(real) ||
    isUnmappablePathAlias(lexical) ||
    isUnmappablePathAlias(real) ||
    isMacNoFollowPath(lexical)
  ) {
    throw new ForbiddenMountError(hostPath);
  }
  // A source that CONTAINS the docker socket (its directory, `/var`, `/run`) hands the container
  // the socket on a ro bind that still accepts connect(). Compared in every spelling of both sides.
  const sources = [...new Set([lexical, real])].map(foldForDeny);
  for (const sock of dockerSocketPaths()) {
    const sockSpellings = [
      ...new Set([
        sock,
        realPathOrLexical(sock),
        join(realPathOrLexical(dirname(sock)), basename(sock)),
      ]),
    ].map(foldForDeny);
    if (sources.some((s) => sockSpellings.some((k) => isUnderPath(k, s)))) {
      throw new ForbiddenMountError(hostPath);
    }
  }
  if (opts.denyEthosHome === false) return;
  const home = resolvePath(opts.ethosHome ?? join(homedir(), '.ethos'));
  const homes = [
    ...new Set([home, ...defaultEthosStateDirs()].flatMap((h) => [h, realPathOrLexical(h)])),
  ];
  const spellingsOfSource = [...new Set([lexical, real])].map(foldForDeny);
  for (const h of homes.map(foldForDeny)) {
    if (spellingsOfSource.some((s) => isUnderPath(s, h) || isUnderPath(h, s))) {
      throw new ForbiddenMountError(hostPath);
    }
  }
}

/**
 * Whether bind-mount sources on this host resolve case-insensitively: macOS
 * and Windows by default (APFS/NTFS, as Docker Desktop shares them). Decided
 * by platform, not probed — a probe of one directory says nothing about the
 * next. LIMITATION: a Linux host with case-folding directories (ext4
 * `casefold`) is treated as case-sensitive.
 */
export function defaultHostFoldsCase(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32';
}

/** True when `path` equals `prefix` or is nested under it (path-segment safe). */
export function isUnderPath(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
}
