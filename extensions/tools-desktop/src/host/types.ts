import type { Duplex } from 'node:stream';

// Local to the extension in v1 (plan 08 §Interfaces offered). Promoting these to
// packages/types would be a new contract type, which is a structural amendment.

export type DesktopVariant = 'base' | 'office' | 'eval';

export interface DesktopStartSpec {
  sessionKey: string;
  /** Digest-pinned image ref (`...@sha256:...`). */
  image: string;
  resolution: { width: number; height: number };
  /** `proxy` still starts the container with `--network none`: proxy mode is a tunnel over desktopd. */
  network: 'none' | 'proxy';
  limits: { memoryMb: number; cpus: number; shmMb: number; pids: number };
  variant: DesktopVariant;
  /** Enables desktopd's eval ops (`desktopd --eval`). */
  eval?: boolean;
  /**
   * `<host>:<pid>:<startedAt>` of the manager that owns this container. Written as the
   * `ethos.owner` label so another process's reaper can tell a live owner from a dead one.
   */
  owner?: string;
}

/** A container carrying the `ethos.desktop=1` label, as the reaper sees it. */
export interface OwnedContainer {
  name: string;
  /** The `ethos.owner` label; absent on containers started before it existed. */
  owner?: string;
  /** Epoch ms of container creation, when the host could tell. */
  createdAtMs?: number;
}

/** One desktopd request: `op` plus its arguments. `timeoutMs` stays host-side. */
export type DesktopOp = { op: string; timeoutMs?: number } & Record<string, unknown>;

export interface ProxyOpenRequest {
  host: string;
  port: number;
  streamId: number;
}

export interface DesktopChannel {
  request<T>(op: DesktopOp, signal?: AbortSignal): Promise<T>;
  /**
   * Proxy mode (plan 08 D15): desktopd reports each CONNECT as a `proxy_open` event, then the
   * client's bytes as `proxy_data` and its end as `proxy_close`. The host answers with the
   * `proxy_accept`, `proxy_refuse`, `proxy_data` and `proxy_close` ops (PROTOCOL.md). Each hook
   * registers one listener; src/egress.ts is the only consumer.
   */
  onProxyOpen?(cb: (req: ProxyOpenRequest) => void): void;
  onProxyData?(cb: (streamId: number, data: Buffer) => void): void;
  onProxyClose?(cb: (streamId: number) => void): void;
  close(): Promise<void>;
}

export interface DesktopHandle {
  /** Container name. */
  readonly id: string;
  openChannel(): Promise<DesktopChannel>;
  openVnc(mode: 'view' | 'control'): Promise<Duplex>;
  pause?(): Promise<void>;
  resume?(): Promise<void>;
  stop(): Promise<void>;
}

export interface DesktopHost {
  readonly kind: 'docker' | (string & {});
  start(spec: DesktopStartSpec): Promise<DesktopHandle>;
  /** Containers carrying the `ethos.desktop=1` label, running or not. */
  listOwned(): Promise<OwnedContainer[]>;
  /** `docker rm -f` by container name. Used by the start-up reaper. */
  remove(name: string): Promise<void>;
}
