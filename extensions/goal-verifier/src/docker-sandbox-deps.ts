// Constructor deps and limit validation of `DockerCheckSandbox` (decisions P19, D4).
//
// Split out of docker-sandbox.ts to hold the source-size gate; behaviour is unchanged and docker-sandbox.ts
// re-exports `DockerCheckSandboxDeps`.
import type { Logger, Storage } from '@ethosagent/types';

/** Longest delay Node's setTimeout honours; a larger one is clamped to 1 ms. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export interface DockerCheckSandboxDeps {
  storage: Storage;
  stagingRoot: string;
  memoryMb: number;
  /** `--storage-opt size=` in MB; 0 omits it (daemon without quota support, as execution-docker probes). */
  diskMb: number;
  /** Non-root only: 0 and negative values are refused at construction. */
  uid: number;
  gid: number;
  logger: Logger;
  /** Digest-pinned image for manifest/diff/readFiles (needs bash, GNU coreutils/findutils; git for diff text). */
  image: string;
  /** Ethos state dir a workspace may not be, contain or live in. Default `~/.ethos`. */
  ethosHome?: string;
  /** Overrides of the built-in limits (D4 sizes them for real repositories). Exceeding one is `setupCause: 'limit'`. */
  limits?: {
    /** Max bytes of the workspace listing a utility container may print. Default 64 MiB. */
    listingBytes?: number;
    /** Largest apparent size of ONE file the listing accepts; a larger one is cause 'workspace'. Default 1 GiB. */
    fileBytes?: number;
    /** Time allowed for one inspection container (manifest, diff, readFiles). Default 120 s. */
    utilityTimeoutMs?: number;
    /** Time allowed for the prelude (copy of /src into /work). Default 300 s. */
    preludeTimeoutMs?: number;
    /** Time allowed for `docker cp` of the junit report and for the exit-code probe after a failed cp. Default 30 s. */
    cpTimeoutMs?: number;
    /** Largest `/out/junit.xml` read back; a larger one is junitCause 'limit'. Default 8 MiB. */
    junitBytes?: number;
  };
}

export function validateLimits(
  limits: NonNullable<DockerCheckSandboxDeps['limits']> | undefined,
): void {
  for (const [k, v] of Object.entries(limits ?? {})) {
    if (v === undefined) continue;
    const timeout = k.endsWith('TimeoutMs');
    const max = timeout ? MAX_TIMEOUT_MS : Number.MAX_SAFE_INTEGER;
    if (!Number.isInteger(v) || v <= 0 || v > max) {
      throw new Error(`DockerCheckSandbox limits.${k} must be a positive integer <= ${max}`);
    }
  }
}

export interface Outcome {
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
  spawnError: string | null;
}
