// The narrow facade the E2B provider talks to (plan 08 Task 1.1). The real one
// (`createE2BClient`, ./client.ts) wraps the `e2b` SDK; tests inject a mock
// through `createE2BSandboxProvider(ctx, { client })`, so `pnpm test` never
// reaches the network. Option types are the pinned SDK's own (`e2b@2.64.0`,
// dist/index.d.ts), picked to what the adapter sends.
//
// Reads that carry server data (`getInfo`, `list`, `createSnapshot`) return
// `unknown`: the provider narrows them with Zod (./schemas.ts), never with a
// cast.

import type {
  SandboxNetworkUpdate,
  SandboxOnResume,
  SandboxOpts,
  SandboxState,
  SnapshotMode,
} from 'e2b';

/** What `create` sends: never `envs` (plan 07 D8; pinned by provider-recorder.test.ts). */
export type E2BCreateOpts = Pick<
  SandboxOpts,
  | 'template'
  | 'metadata'
  | 'timeoutMs'
  | 'cpuCount'
  | 'allowInternetAccess'
  | 'network'
  | 'lifecycle'
>;

export interface E2BRunOpts {
  /** This command only (`CommandStartOpts.envs`). */
  envs: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  stdin?: string;
  signal?: AbortSignal;
  onStdout(data: string): void;
  onStderr(data: string): void;
}

/** The API key and endpoint every call carries explicitly, so no ambient `E2B_*` env applies. */
export interface E2BConnection {
  apiKey: string;
  domain: string;
}

export interface E2BClientLike {
  create(opts: E2BCreateOpts): Promise<{ sandboxId: string }>;
  /** Resumes a paused box (`Sandbox.connect`); a running one only has its timeout extended. */
  connect(
    sandboxId: string,
    opts: { timeoutMs: number; onResume?: SandboxOnResume },
  ): Promise<{ sandboxId: string }>;
  /** Streams through the callbacks; a non-zero exit is a result, never a throw. */
  run(sandboxId: string, cmd: string, opts: E2BRunOpts): Promise<{ exitCode: number }>;
  readFile(sandboxId: string, path: string): Promise<Uint8Array>;
  writeFile(sandboxId: string, path: string, data: Uint8Array): Promise<void>;
  /** `true` when paused now, `false` when it was already paused. */
  pause(sandboxId: string, opts: { mode: SnapshotMode; strict: boolean }): Promise<boolean>;
  setTimeout(sandboxId: string, timeoutMs: number): Promise<void>;
  /** `false` when the box was not found. */
  kill(sandboxId: string): Promise<boolean>;
  getInfo(sandboxId: string): Promise<unknown>;
  /** Every page of `Sandbox.list` for this query. */
  list(query: { metadata: Record<string, string>; state: SandboxState[] }): Promise<unknown[]>;
  createSnapshot(sandboxId: string, opts: { mode: SnapshotMode }): Promise<unknown>;
  /** `Sandbox.deleteSnapshot` (d.ts:10724): `true` when deleted, `false` when it was not found. */
  deleteSnapshot(snapshotId: string): Promise<boolean>;
  /**
   * `Sandbox.updateNetwork` (d.ts:10673): replaces the box's whole egress config, header rules
   * included (`SandboxNetworkUpdate`, d.ts:10023). Returns nothing: the network config (whose
   * `rules` hold header values) is never read back.
   */
  updateNetwork(sandboxId: string, network: SandboxNetworkUpdate): Promise<void>;
}

export type E2BClientFactory = (conn: E2BConnection) => E2BClientLike;
