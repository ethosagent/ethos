// The narrow facade the Fly Machines provider talks to. The real one (`createFlyClient`,
// ./client.ts) is a REST client over an INJECTED fetch; tests inject a mock through
// `createFlyMachinesSandboxProvider(ctx, { client })`, so `pnpm test` never reaches the network.
// Reads that carry server data return `unknown`: the provider narrows them with Zod
// (./schemas.ts), never with a cast.

/** What a REST response must offer; the global `fetch` Response satisfies it. */
export interface FetchResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** An injected fetch. The adapter never reads the global one. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<FetchResponseLike>;

/** The token, app and transport every call carries explicitly. */
export interface FlyConnection {
  token: string;
  app: string;
  fetch: FetchLike;
}

export interface FlyVolumeCreate {
  name: string;
  region?: string;
  size_gb: number;
}

export interface FlyMachineCreate {
  name: string;
  region?: string;
  config: {
    image: string;
    guest: { cpu_kind: 'shared'; cpus: number; memory_mb: number };
    mounts: Array<{ volume: string; path: string }>;
    metadata: Record<string, string>;
    /** Keeps the machine alive: the image's own entrypoint is replaced. */
    init: { exec: string[] };
    restart: { policy: 'no' };
    auto_destroy: false;
  };
}

export interface FlyExecRequest {
  cmd: string;
  cwd: string;
  /** For this call only; sent as `env K=V` arguments of one exec (the API has no env field). */
  env: Record<string, string>;
  stdin?: string;
  timeoutSec: number;
  signal?: AbortSignal;
}

export type FlyWaitState = 'started' | 'stopped' | 'suspended' | 'destroyed' | 'settled';

export interface FlyClientLike {
  createVolume(req: FlyVolumeCreate): Promise<unknown>;
  deleteVolume(volumeId: string): Promise<void>;
  listVolumes(): Promise<unknown[]>;
  createMachine(req: FlyMachineCreate): Promise<unknown>;
  getMachine(id: string): Promise<unknown>;
  /** Every page; `metadata` is sent as `metadata.<key>=<value>` filters. */
  listMachines(query: { metadata: Record<string, string> }): Promise<unknown[]>;
  startMachine(id: string, nonce?: string): Promise<void>;
  stopMachine(id: string, nonce?: string): Promise<void>;
  suspendMachine(id: string, nonce?: string): Promise<void>;
  /** Blocks up to `timeoutSec` (max 60) for the state; a timeout is a `FlyApiError` (408). */
  waitMachine(
    id: string,
    opts: { state: FlyWaitState; timeoutSec: number; instanceId?: string },
  ): Promise<void>;
  deleteMachine(id: string, opts: { force: boolean; nonce?: string }): Promise<void>;
  setMetadata(id: string, key: string, value: string, nonce?: string): Promise<void>;
  /** 409 when someone else holds the lease. */
  acquireLease(id: string, opts: { ttlSec: number }): Promise<unknown>;
  releaseLease(id: string, nonce: string): Promise<void>;
  /** Not streamed: the whole output returns when the command completes. */
  exec(id: string, req: FlyExecRequest): Promise<unknown>;
  /** The API has no file endpoint: implemented through exec + base64. */
  readFile(id: string, path: string): Promise<Uint8Array>;
  writeFile(id: string, path: string, data: Uint8Array): Promise<void>;
  /** `/proc/sys/kernel/random/boot_id`: unchanged by a snapshot resume, new on a cold boot. */
  bootId(id: string): Promise<string | null>;
}

export type FlyClientFactory = (conn: FlyConnection) => FlyClientLike;
