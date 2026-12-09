// The one place a `docker` process is spawned. Every argv is an array handed to `spawn` with no
// shell; the process sees only the allow-listed host env (`hostEnvFor`), never the agent's.
// Tests replace the whole function (`DockerRun`), so no unit test needs a daemon.

import { spawn } from 'node:child_process';

export interface DockerRunOpts {
  stdin?: string | Uint8Array;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Stream stdout here instead of buffering it. */
  onStdout?: (data: Buffer) => void;
  onStderr?: (data: Buffer) => void;
  /** Fail with `output-limit` when buffered stdout would pass this. Default 256 MiB. */
  maxStdoutBytes?: number;
}

export interface DockerRunResult {
  exitCode: number;
  stdout: Buffer;
  stderr: string;
}

/** `args` is the docker subcommand and its words, without the binary. */
export type DockerRun = (args: readonly string[], opts: DockerRunOpts) => Promise<DockerRunResult>;

export type DockerRunFailure = 'timeout' | 'abort' | 'spawn' | 'signal' | 'output-limit';

export class DockerRunError extends Error {
  readonly reason: DockerRunFailure;
  constructor(reason: DockerRunFailure, message: string) {
    super(message);
    this.name = 'DockerRunError';
    this.reason = reason;
  }
}

const DEFAULT_MAX_STDOUT = 256 * 1024 * 1024;
const STDERR_KEEP = 64 * 1024;

/** What the docker CLI itself may read from the host env; everything else (secrets, LD_*) is dropped. */
const HOST_ENV_ALLOW = [
  'PATH',
  'HOME',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
] as const;

export function hostEnvFor(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of HOST_ENV_ALLOW) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function createDockerRun(deps: {
  /** Default `docker`; resolved through the allow-listed PATH. */
  bin?: string;
  env: Record<string, string>;
}): DockerRun {
  const bin = deps.bin ?? 'docker';
  return (args, opts) =>
    new Promise<DockerRunResult>((resolve, reject) => {
      if (opts.signal?.aborted) {
        reject(new DockerRunError('abort', 'docker call aborted'));
        return;
      }
      const child = spawn(bin, [...args], { env: deps.env, stdio: ['pipe', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      let outBytes = 0;
      let err = Buffer.alloc(0);
      let settled = false;
      const cap = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT;

      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const fail = (e: DockerRunError): void =>
        finish(() => {
          child.kill('SIGKILL');
          reject(e);
        });
      const onAbort = (): void => fail(new DockerRunError('abort', 'docker call aborted'));
      const timer = setTimeout(
        () =>
          fail(new DockerRunError('timeout', `docker call timed out after ${opts.timeoutMs}ms`)),
        opts.timeoutMs ?? 2_147_483_647,
      );
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout.on('data', (c: Buffer) => {
        if (opts.onStdout) {
          opts.onStdout(c);
          return;
        }
        outBytes += c.length;
        if (outBytes > cap) {
          fail(new DockerRunError('output-limit', `docker output passed ${cap} bytes`));
          return;
        }
        out.push(c);
      });
      child.stderr.on('data', (c: Buffer) => {
        opts.onStderr?.(c);
        if (err.length < STDERR_KEEP) err = Buffer.concat([err, c]).subarray(0, STDERR_KEEP);
      });
      child.on('error', (e) =>
        fail(new DockerRunError('spawn', `cannot run ${bin}: ${e.message}`)),
      );
      child.on('close', (code, sig) => {
        if (code === null) {
          fail(new DockerRunError('signal', `docker killed by ${sig ?? 'a signal'}`));
          return;
        }
        finish(() =>
          resolve({ exitCode: code, stdout: Buffer.concat(out), stderr: err.toString('utf8') }),
        );
      });
      // A closed stdin (the process exited early) is not a failure of ours.
      child.stdin.on('error', () => undefined);
      if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
      else child.stdin.end();
    });
}
