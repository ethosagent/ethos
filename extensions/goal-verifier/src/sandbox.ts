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
 * - 'limit': a size, count or time limit was exceeded (prelude or inspection timeout, the
 *   prelude's own disk-full probe, listing output ceiling). D3 maps it to unverifiable.
 *   LIMITATION (no enforcer): a worker can force 'limit' with a merely huge tree (millions of
 *   files, or many files each under `limits.fileBytes`); raising the limits does not cure that,
 *   so repeated 'limit' on one goal needs a human, not just a bigger limit. A single file over
 *   `limits.fileBytes` is 'workspace', not 'limit' (docker-sandbox.it.test.ts, sparse 64 GiB case).
 *   No cause reads stderr or file names (P26): `causeForPrelude` in docker-sandbox.ts.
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
  /** Raw `/out/junit.xml` (<= `limits.junitBytes`, default 8 MiB, read as a single regular file out of `docker cp`) or null. Never parsed here; parseJUnit's `{error}` must map to unverifiable. */
  junit: string | null;
  durationMs: number;
  /**
   * Why `junit` is null although the caller asked for it and the check ran to completion (P25, P26):
   * 'workspace' = the check left nothing, or a symlink/FIFO/directory, at `/out/junit.xml`; 'limit'
   * = the report is over `limits.junitBytes` (default 8 MiB), or the check processes could not be
   * stopped before reading (worker-forcible: review, never a pass, rule-12 limitation in
   * docker-sandbox.ts); 'infra' = `docker cp` timed out or failed on a regular file, or the docker CLI could not even spawn the freeze (spawn error, exit 125); any other freeze failure is 'limit' (worker-forcible, and it includes a daemon error or a vanished container: `docker exec` exits 1 for those on Docker 27, the same code a killed freezer gives). Decided on a
   * container whose check processes were stopped first, from our own `docker cp` result, the tar
   * entry type and exit codes, never from text the worker wrote. null when junit was returned, not wanted, or
   * the check timed out (it is not read then).
   */
  junitCause: SetupCause | null;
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
