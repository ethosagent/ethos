// The narrow facade the Modal provider talks to (plan 08 Task 2.1). The real one
// (`createModalClient`, ./client.ts) wraps the `modal` SDK; tests inject a mock through
// `createModalSandboxProvider(ctx, { client })`, so `pnpm test` never reaches the network.
// Option types are the pinned SDK's own (`modal@0.11.1`, dist/index.d.ts), picked to what the
// adapter sends.
//
// Reads that carry server data (`snapshotFilesystem`, `poll`, `list`) return `unknown`: the
// provider narrows them with Zod (./schemas.ts), never with a cast.

import type { SandboxCreateParams } from 'modal';

/** Where a new box's filesystem comes from. */
export type ModalImageSource =
  /** A registry tag; `withTools` layers git, curl and CA certs on top (the default image). */
  | { registry: string; withTools: boolean }
  /** A filesystem snapshot or seed image, by `Image.imageId`. */
  | { imageId: string };

/** What `create` sends: never `env`/`secrets` (plan 07 D8; pinned by provider-recorder.test.ts). */
export interface ModalCreateOpts
  extends Pick<
    SandboxCreateParams,
    | 'cpu'
    | 'memoryMiB'
    | 'gpu'
    | 'timeoutMs'
    | 'idleTimeoutMs'
    | 'regions'
    | 'tags'
    | 'blockNetwork'
    | 'outboundCidrAllowlist'
    | 'outboundDomainAllowlist'
  > {
  image: ModalImageSource;
}

export interface ModalRunOpts {
  /** This command only (`SandboxExecParams.env`). */
  env: Record<string, string>;
  workdir?: string;
  timeoutMs?: number;
  stdin?: string;
  signal?: AbortSignal;
  onStdout(data: string): void;
  onStderr(data: string): void;
}

/** The token pair and scope every call carries explicitly, so no ambient `MODAL_TOKEN_*` applies. */
export interface ModalConnection {
  tokenId: string;
  tokenSecret: string;
  /** `ModalClientParams.environment` (d.ts:10745). */
  environment?: string;
  /** The Modal App every box is created under (`apps.fromName`, d.ts:10871). */
  appName: string;
}

export interface ModalClientLike {
  /**
   * `{ imageGone }` when the `image.imageId` no longer exists: the one image lookup happens
   * inside `create`, so the adapter needs no `imageExists` pre-check (`restore-lookup.test.ts`).
   */
  create(opts: ModalCreateOpts): Promise<{ sandboxId: string } | { imageGone: string }>;
  /** Streams through the callbacks; a non-zero exit is a result, never a throw. */
  run(sandboxId: string, argv: string[], opts: ModalRunOpts): Promise<{ exitCode: number }>;
  readFile(sandboxId: string, path: string): Promise<Uint8Array>;
  writeFile(sandboxId: string, path: string, data: Uint8Array): Promise<void>;
  /** `Sandbox.snapshotFilesystem` (d.ts:10513); `ttlMs: null` retains the image indefinitely. */
  snapshotFilesystem(sandboxId: string, opts: { ttlMs: number | null }): Promise<unknown>;
  terminate(sandboxId: string): Promise<void>;
  /** `Sandbox.poll`: `null` while running, else the exit code. */
  poll(sandboxId: string): Promise<unknown>;
  /** Running boxes of the App carrying every tag, with the tags the server holds. */
  list(tags: Record<string, string>): Promise<unknown[]>;
  /** Resolves when the image exists; a missing or expired one throws (`images.fromId`, d.ts:8672). */
  imageExists(imageId: string): Promise<void>;
  /** `images.delete` (d.ts:8712); a missing image throws. */
  deleteImage(imageId: string): Promise<void>;
}

export type ModalClientFactory = (conn: ModalConnection) => ModalClientLike;
