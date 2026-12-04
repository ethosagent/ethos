import type { SandboxAttestation } from '@ethosagent/types';

/** One check run in a fresh container. Secrets are already resolved by the caller. */
export interface CheckRunPlan {
  goalId: string;
  attemptN: number;
  checkId: string;
  /** Digest-pinned (`@sha256:`); anything else is refused. */
  image: string;
  run: string;
  timeoutSec: number;
  network: 'none' | 'bridge';
  /** Passed to the container by NAME only (`-e NAME`); values never appear in docker's argv. */
  env: Record<string, string>;
  workspace: { hostPath: string; mode: 'snapshot' | 'readonly' };
  /** Raw content, already hash-checked by the caller. Restored over the copy before the check runs. */
  lockedFiles: Array<{ path: string; content: string }>;
  wantJUnit: boolean;
}

/**
 * Why a check never ran (decisions P21), for the caller's verdict mapping:
 * - 'workspace': the worker's tree caused it (unreadable entries, a directory or symlink at a
 *   locked path, a tree that keeps changing). Decided by the prelude exec's own exit code
 *   (docker-sandbox.ts PRELUDE_* constants). D3 maps it to a check FAIL naming the cause.
 * - 'limit': a size, count or time limit was exceeded (prelude timeout, no space left, listing
 *   output ceiling). D3 maps it to unverifiable; the operator raises the limits.
 * - 'infra': docker create/start/exec/cp failed, or the request itself was refused (env name,
 *   workspace vetting, staging). D3 maps it to unverifiable.
 */
export type SetupCause = 'infra' | 'workspace' | 'limit';

export interface CheckRunResult {
  /** null when the process was killed (timeout, byte ceiling) or never started. */
  exitCode: number | null;
  timedOut: boolean;
  /**
   * The check never ran: docker create/start failed (decided by the docker CLI's exit code), the
   * prelude exec exited non-zero or twice reported an unstable workspace, or staging failed. A
   * check's own output or exit code (97, 98, 125, a fake marker) can never set this.
   */
  setupFailed: boolean;
  /** Why setup failed; null exactly when `setupFailed` is false. Pinned by the P21 cases in docker-sandbox.it.test.ts. */
  setupCause: SetupCause | null;
  stdout: string;
  stderr: string;
  /** Set on BOTH streams when the 1 MiB ceiling killed the container: either stream may be incomplete. */
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** Raw `/out/junit.xml` (<= 1 MiB, read as a single regular file out of `docker cp`) or null. Never parsed here; parseJUnit's `{error}` must map to unverifiable. */
  junit: string | null;
  durationMs: number;
  /** Best-effort `docker inspect` of the running container; null when it was gone before the first poll. */
  attestation: SandboxAttestation | null;
}

export interface WorkspaceManifest {
  sha256: string;
  gitHead: string | null;
  /**
   * NUL-separated `path type mode size sha256` records of EVERY path under the workspace (`.git`
   * included), sorted; a symlink's digest is its target string. The `baselineManifest` argument
   * of `diff`: it must be stored tamper-proof by the caller. Format: manifest-listing.ts.
   */
  listing: string;
}

export interface CheckSandbox {
  isAvailable(): Promise<boolean>;
  run(plan: CheckRunPlan, signal: AbortSignal): Promise<CheckRunResult>;
  manifest(workspaceHostPath: string, signal: AbortSignal): Promise<WorkspaceManifest>;
  diff(
    i: { workspaceHostPath: string; gitHead: string | null; baselineManifest: string },
    signal: AbortSignal,
  ): Promise<{ text: string; changedPaths: string[]; truncated: boolean }>;
  readFiles(
    workspaceHostPath: string,
    paths: readonly string[],
    signal: AbortSignal,
  ): Promise<Array<{ path: string; content: string } | { path: string; error: string }>>;
}
