// The narrow facade the Daytona provider talks to (plan 08 Task 2.2). The real one
// (`createDaytonaClient`, ./client.ts) wraps the v0 client of `@daytona/sdk@2.0.0`
// (`new Daytona({ apiKey }).v0`); tests inject a mock through
// `createDaytonaSandboxProvider(ctx, { client })`, so `pnpm test` never reaches the network.
// Option types are the SDK's own, picked to what the adapter sends.
//
// Reads that carry server data (`create`, `get`, `list`) return `unknown`: the provider narrows
// them with Zod (./schemas.ts), never with a cast.

import type { CreateSandboxFromSnapshotParams } from '@daytona/sdk/v0';

/**
 * What `create` sends. Never `envVars`, `secrets` or `volumes`: a secret reaches a box only
 * through one command's env (plan 07 D8; pinned by provider-recorder.test.ts).
 */
export type DaytonaCreateOpts = Pick<
  CreateSandboxFromSnapshotParams,
  | 'snapshot'
  | 'labels'
  | 'autoStopInterval'
  | 'autoPauseInterval'
  | 'autoDeleteInterval'
  | 'autoArchiveInterval'
  | 'networkBlockAll'
  | 'networkAllowList'
  | 'target'
>;

/** What `updateNetworkSettings` sends: create's network fields. */
export type DaytonaNetworkSettings = Pick<
  DaytonaCreateOpts,
  'networkBlockAll' | 'networkAllowList'
>;

export interface DaytonaRunOpts {
  /** This command only (`Process.executeCommand`'s `env`). */
  envs: Record<string, string>;
  cwd?: string;
  /** Whole seconds; the SDK terminates the command when it elapses. */
  timeoutSeconds?: number;
  signal?: AbortSignal;
  onStdout(data: string): void;
  onStderr(data: string): void;
}

/** The API key every call carries explicitly, so no ambient `DAYTONA_API_KEY` applies. */
export interface DaytonaConnection {
  apiKey: string;
}

export interface DaytonaClientLike {
  /** Creates and waits until started; resolves to the box's info. */
  create(opts: DaytonaCreateOpts): Promise<unknown>;
  /** A fresh read of one box; throws a not-found error when it does not exist. */
  get(sandboxId: string): Promise<unknown>;
  /** Starts a stopped or archived box, or resumes a paused one (`SandboxApi.startSandbox`). */
  start(sandboxId: string): Promise<void>;
  stop(sandboxId: string): Promise<void>;
  /** Freezes the box with its memory; only `linux-vm` boxes can pause. */
  pause(sandboxId: string): Promise<void>;
  /** Idempotent only through the provider: a missing box throws not-found. */
  delete(sandboxId: string): Promise<void>;
  /** Runs through the callbacks; a non-zero exit is a result, never a throw. */
  run(sandboxId: string, cmd: string, opts: DaytonaRunOpts): Promise<{ exitCode: number }>;
  readFile(sandboxId: string, path: string): Promise<Uint8Array>;
  writeFile(sandboxId: string, path: string, data: Uint8Array): Promise<void>;
  /** `setAutostopInterval` or `setAutoPauseInterval`, in whole minutes (0 disables). */
  setAutoInterval(sandboxId: string, kind: 'stop' | 'pause', minutes: number): Promise<void>;
  /**
   * Replaces the box's outbound policy (`Sandbox.updateNetworkSettings`, v0 Sandbox.d.ts:555), the
   * same mechanism create's `networkBlockAll` / `networkAllowList` use.
   */
  updateNetworkSettings(sandboxId: string, settings: DaytonaNetworkSettings): Promise<void>;
  /** Resets the idle timer without changing state (`Sandbox.refreshActivity`). */
  refreshActivity(sandboxId: string): Promise<void>;
  /** Every box carrying all of these labels. */
  list(labels: Record<string, string>): Promise<unknown[]>;
  /** Captures the box's filesystem as the named snapshot (`Sandbox.createSnapshot`). */
  createSnapshot(sandboxId: string, name: string): Promise<void>;
}

export type DaytonaClientFactory = (conn: DaytonaConnection) => DaytonaClientLike;
