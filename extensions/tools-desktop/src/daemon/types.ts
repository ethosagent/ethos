// Types shared by desktopd. This directory is bundled into a single
// dependency-free script (dist/desktopd.js) that runs inside the container,
// so nothing here may import from @ethosagent/* or from ../src.

export const PROTOCOL_VERSION = 1;

export type ErrorCode =
  | 'input_invalid'
  | 'unknown_op'
  | 'forbidden'
  | 'not_found'
  | 'too_large'
  | 'timeout'
  | 'exec_failed'
  | 'eval_disabled';

export interface RunResult {
  /** Process exit code. Non-zero is returned, not thrown. */
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface RunOpts {
  input?: Uint8Array;
  timeoutMs?: number;
}

/**
 * Runs `binary` with an argv array through execFile. There is no shell, so no
 * argument is ever parsed as shell syntax. Rejects when the process cannot be
 * spawned or is killed on timeout (`killed: true`).
 */
export type Run = (binary: string, argv: readonly string[], opts?: RunOpts) => Promise<RunResult>;

export interface FsStat {
  size: number;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

export interface DaemonFs {
  lstat(path: string): Promise<FsStat>;
  read(path: string, offset: number, length: number): Promise<Buffer>;
  readFile(path: string): Promise<Buffer>;
  writeFile(path: string, data: Uint8Array, opts?: { append?: boolean }): Promise<void>;
  unlink(path: string): Promise<void>;
  /** Recursive; succeeds when the directory exists. */
  mkdir(path: string): Promise<void>;
}

export interface DaemonDeps {
  run: Run;
  fs: DaemonFs;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** True only when the host started desktopd with `--eval`. */
  evalEnabled: boolean;
  /** Scratch directory for scrot output (the container's tmpfs /tmp). */
  tmpDir: string;
  /** Home of the desktop user, e.g. /home/ethos. Inbox, Outbox and Desktop live here. */
  homeDir: string;
  /**
   * Starts `binary` detached (no stdio, no wait) with exactly `env`. Used only by `eval_setup launch`,
   * so a fixture app is running before the agent's first screenshot. Absent in unit tests that do not launch.
   */
  spawnDetached?: (binary: string, argv: readonly string[], env: Record<string, string>) => void;
  /** `proxy_*` ops, present only when the host started desktopd with `--proxy` (ops/proxy.ts). */
  proxyOps?: Record<string, (args: Record<string, unknown>) => Promise<Record<string, unknown>>>;
}

export type Reply =
  | { id: number | string | null; ok: true; [key: string]: unknown }
  | { id: number | string | null; ok: false; code: ErrorCode; error: string };

export interface Desktopd {
  handle(request: unknown): Promise<Reply>;
}

export class OpError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'OpError';
    this.code = code;
  }
}
