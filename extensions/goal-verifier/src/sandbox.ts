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

export interface CheckRunResult {
  /** null when the process was killed (timeout, byte ceiling) or never started. */
  exitCode: number | null;
  timedOut: boolean;
  /** Prelude failed, workspace unstable twice, docker refused to start, or staging failed: the check never ran. */
  setupFailed: boolean;
  stdout: string;
  stderr: string;
  /** Set on BOTH streams when the 1 MiB ceiling killed the container: either stream may be incomplete. */
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  /** Raw `/out/junit.xml` (<= 1 MiB) or null. Never parsed here; parseJUnit's `{error}` must map to unverifiable. */
  junit: string | null;
  durationMs: number;
  /** Best-effort `docker inspect` of the running container; null when it was gone before the first poll. */
  attestation: SandboxAttestation | null;
}

export interface WorkspaceManifest {
  sha256: string;
  gitHead: string | null;
  /** `path|size|mtime` lines, sorted. The `baselineManifest` argument of `diff` for non-git workspaces. */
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
