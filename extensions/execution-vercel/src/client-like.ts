// The narrow facade the Vercel provider talks to (plan 08 Task 2.3). The real one
// (`createVercelClient`, ./client.ts) wraps `@vercel/sandbox@4.0.0`; tests inject a mock
// through `createVercelSandboxProvider(ctx, { client })`, so `pnpm test` never reaches the
// network. A sandbox is addressed by its NAME (dist/sandbox.d.ts:349): that is the port's
// `providerId`.
//
// Reads that carry server data (`getInfo`, `list`, `stop`, `snapshot`) return `unknown`: the
// provider narrows them with Zod (./schemas.ts), never with a cast.

import type { NetworkPolicy } from '@vercel/sandbox';

/** The three credentials every call carries explicitly (dist/utils/get-credentials.d.ts:4-18). */
export interface VercelConnection {
  token: string;
  teamId: string;
  projectId: string;
}

/** What `create` sends: never `env` (plan 07 D8; pinned by provider-recorder.test.ts). */
export interface VercelCreateOpts {
  /** A VCR image (`RuntimeOrImage.image`, dist/sandbox.d.ts:216); absent = the SDK default. */
  image?: string;
  /** Start from a snapshot (`source: { type: 'snapshot' }`, dist/sandbox.d.ts:218-225). */
  snapshotId?: string;
  region?: string;
  vcpus: number;
  timeoutMs: number;
  tags: Record<string, string>;
  networkPolicy: NetworkPolicy;
  /** `snapshotExpiration` (dist/sandbox.d.ts:143); `0` = never. */
  snapshotExpirationMs: number;
}

export interface VercelRunOpts {
  /** This command only. */
  env: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  stdin?: string;
  signal?: AbortSignal;
  /** Run as root (`RunCommandParamsBase.sudo`, dist/session.d.ts:40). */
  sudo?: boolean;
  onStdout(data: string): void;
  onStderr(data: string): void;
}

export interface VercelClientLike {
  /** Creates a persistent sandbox with a running session. */
  create(opts: VercelCreateOpts): Promise<{ name: string }>;
  /** `Sandbox.get({ resume: true })`: a NEW SESSION of the same named sandbox. */
  resume(name: string): Promise<void>;
  /** Streams through the callbacks; a non-zero exit is a result, never a throw. */
  run(name: string, cmd: string, opts: VercelRunOpts): Promise<{ exitCode: number }>;
  /** `null` when the file does not exist. */
  readFile(name: string, path: string): Promise<Uint8Array | null>;
  writeFile(name: string, path: string, data: Uint8Array): Promise<void>;
  /** Stops the session; a persistent sandbox snapshots its filesystem. */
  stop(name: string): Promise<unknown>;
  /** `false` when the sandbox was not found. */
  delete(name: string): Promise<boolean>;
  /** Never resumes: a fresh read of the sandbox and its current session. */
  getInfo(name: string): Promise<unknown>;
  /** Every page of `Sandbox.list`, for one `{ key: value }` tag (the SDK takes only one). */
  list(tag?: { key: string; value: string }): Promise<unknown[]>;
  /** Extends the running session by `ms` (dist/sandbox.d.ts:981). */
  extendTimeout(name: string, ms: number): Promise<void>;
  /** `Sandbox.update({ networkPolicy })`: applies to a running session, else saved for the next (dist/sandbox.d.ts:1113). */
  setNetworkPolicy(name: string, policy: NetworkPolicy): Promise<void>;
  /** Captures a snapshot; the SDK STOPS the sandbox doing so (dist/sandbox.d.ts:1093). */
  snapshot(name: string, opts: { expirationMs: number }): Promise<unknown>;
}

export type VercelClientFactory = (conn: VercelConnection) => VercelClientLike;
