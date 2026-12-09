import { createHash } from 'node:crypto';
import { Duplex, type Readable, type Writable } from 'node:stream';
import type { Logger } from '@ethosagent/types';
import { DesktopError } from '../errors';
import { createNdjsonChannel } from './ndjson-channel';
import type {
  DesktopChannel,
  DesktopHandle,
  DesktopHost,
  DesktopStartSpec,
  OwnedContainer,
} from './types';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
/** Runs a short-lived docker command to completion. Non-zero exit is returned, not thrown. */
export type ExecFn = (bin: string, argv: readonly string[]) => Promise<ExecResult>;

export interface SpawnedProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(): void;
  onExit(cb: (code: number | null) => void): void;
}
/** Starts a long-lived child with piped stdio (`docker exec -i ...`). */
export type SpawnFn = (bin: string, argv: readonly string[]) => SpawnedProcess;

export interface DockerDesktopHostOptions {
  dockerBin: string;
  /** Passed as `docker -H <host>` on every call. Wiring reads it from config; this file reads no env. */
  dockerHost?: string;
  /** Required: wiring supplies the real process plumbing (packages/wiring/src/desktop-docker-process.ts). */
  exec: ExecFn;
  spawn: SpawnFn;
  logger?: Logger;
  /** How long `openChannel` waits for Xvfb and desktopd to come up. Default 30 s. */
  readyTimeoutMs?: number;
  retryDelayMs?: number;
}

export const DESKTOPD_PATH = '/opt/ethos/desktopd.js';
export const VNC_VIEW_PORT = 5900;
export const VNC_CONTROL_PORT = 5901;
export const OWNER_LABEL = 'ethos.desktop=1';
export const OWNER_PROCESS_LABEL = 'ethos.owner';

const SESSION_HASH_LEN = 16;

function sessionHash(sessionKey: string): string {
  return createHash('sha256').update(sessionKey).digest('hex').slice(0, SESSION_HASH_LEN);
}

export function containerNameFor(sessionKey: string): string {
  return `ethos-desktop-${sessionHash(sessionKey)}`;
}

// Same grammar as dockerImageRefError (packages/config/src/builders/execution.ts).
const DIGEST_PINNED_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;

/**
 * The `docker run` argv of plan 08 D6. Same flag set and the same digest-pin
 * rule as extensions/execution-docker (`buildKeepAliveArgs`,
 * `InvalidImageRefError`): an extension may not import another extension, so
 * the check is repeated here and pinned by src/__tests__/docker-host.test.ts.
 * No `-v`, no `-p`, and `--network none` even in proxy mode (proxy is a tunnel
 * over desktopd, never a network).
 */
export function buildDesktopRunArgs(spec: DesktopStartSpec): string[] {
  if (!DIGEST_PINNED_IMAGE.test(spec.image)) {
    throw new DesktopError(
      'invalid_image',
      `Desktop image must be digest-pinned (@sha256:): ${spec.image}`,
      'Run `ethos desktop build-image` and paste the printed ref into desktop.image in config.yaml.',
    );
  }
  const { memoryMb, cpus, shmMb, pids } = spec.limits;
  const hash = sessionHash(spec.sessionKey);
  return [
    'run',
    '-d',
    '--name',
    `ethos-desktop-${hash}`,
    '--label',
    OWNER_LABEL,
    '--label',
    `ethos.session=${hash}`,
    ...(spec.owner ? ['--label', `${OWNER_PROCESS_LABEL}=${spec.owner}`] : []),
    '--network',
    'none',
    '--memory',
    `${memoryMb}m`,
    '--memory-swap',
    `${memoryMb}m`,
    '--cpus',
    String(cpus),
    '--pids-limit',
    String(pids),
    '--shm-size',
    `${shmMb}m`,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    '1000:1000',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=256m',
    '--pull=never',
    // Container env read by image/desktop-init.sh; not tool-code configuration.
    '-e',
    `DESKTOP_W=${spec.resolution.width}`,
    '-e',
    `DESKTOP_H=${spec.resolution.height}`,
    '--',
    spec.image,
  ];
}

export class DockerDesktopHost implements DesktopHost {
  readonly kind = 'docker';
  private readonly exec: ExecFn;
  private readonly spawn: SpawnFn;

  constructor(private readonly opts: DockerDesktopHostOptions) {
    this.exec = opts.exec;
    this.spawn = opts.spawn;
  }

  private args(argv: readonly string[]): string[] {
    return this.opts.dockerHost ? ['-H', this.opts.dockerHost, ...argv] : [...argv];
  }

  private docker(argv: readonly string[]): Promise<ExecResult> {
    return this.exec(this.opts.dockerBin, this.args(argv));
  }

  async start(spec: DesktopStartSpec): Promise<DesktopHandle> {
    const runArgs = buildDesktopRunArgs(spec);
    const name = containerNameFor(spec.sessionKey);
    // A container of this name can only be a leftover of a crashed run: the
    // manager is the single owner of a session's container.
    await this.docker(['rm', '-f', name]);
    const r = await this.docker(runArgs);
    if (r.code !== 0) {
      throw new DesktopError(
        'host_failed',
        `docker run failed (exit ${r.code}): ${r.stderr.trim().slice(0, 500)}`,
        'Check that Docker is running and that desktop.image exists locally (--pull=never).',
      );
    }
    return new DockerDesktopHandle(
      name,
      spec,
      this.opts,
      (argv) => this.docker(argv),
      this.spawn,
      (a) => this.args(a),
    );
  }

  async listOwned(): Promise<OwnedContainer[]> {
    const r = await this.docker([
      'ps',
      '-a',
      '--filter',
      `label=${OWNER_LABEL}`,
      '--format',
      `{{.Names}}\t{{.Label "${OWNER_PROCESS_LABEL}"}}\t{{.CreatedAt}}`,
    ]);
    if (r.code !== 0) {
      throw new DesktopError('host_failed', `docker ps failed: ${r.stderr.trim().slice(0, 500)}`);
    }
    return r.stdout
      .split('\n')
      .filter((l) => l.length > 0)
      .map((line) => {
        const [name = '', owner = '', created = ''] = line.split('\t');
        // CreatedAt is "2026-11-28 10:00:00 +0000 UTC": drop the zone name, keep the numeric offset.
        const ms = Date.parse(created.split(' ').slice(0, 3).join(' '));
        return {
          name,
          ...(owner ? { owner } : {}),
          ...(Number.isNaN(ms) ? {} : { createdAtMs: ms }),
        };
      });
  }

  async remove(name: string): Promise<void> {
    await this.docker(['rm', '-f', name]);
  }
}

class DockerDesktopHandle implements DesktopHandle {
  private stopped = false;
  private readonly procs = new Set<SpawnedProcess>();
  private readonly channels = new Set<DesktopChannel>();

  constructor(
    readonly id: string,
    private readonly spec: DesktopStartSpec,
    private readonly opts: DockerDesktopHostOptions,
    private readonly docker: (argv: readonly string[]) => Promise<ExecResult>,
    private readonly spawn: SpawnFn,
    private readonly withHost: (argv: readonly string[]) => string[],
  ) {}

  private spawnExec(rest: readonly string[]): SpawnedProcess {
    const proc = this.spawn(this.opts.dockerBin, this.withHost(['exec', '-i', this.id, ...rest]));
    this.procs.add(proc);
    proc.stderr.on('data', (c: Buffer) =>
      this.opts.logger?.debug('desktopd stderr', { line: c.toString().slice(0, 500) }),
    );
    proc.onExit(() => this.procs.delete(proc));
    return proc;
  }

  private spawnChannel(): DesktopChannel {
    const proc = this.spawnExec([
      'node',
      DESKTOPD_PATH,
      ...(this.spec.eval ? ['--eval'] : []),
      ...(this.spec.network === 'proxy' ? ['--proxy'] : []),
    ]);
    const channel: DesktopChannel = createNdjsonChannel({
      input: proc.stdout,
      output: proc.stdin,
      onClose: () => {
        proc.kill();
        this.channels.delete(channel);
      },
      onStray: (line) => this.opts.logger?.warn('desktopd stray line', { line }),
    });
    this.channels.add(channel);
    return channel;
  }

  async openChannel(): Promise<DesktopChannel> {
    const deadline = Date.now() + (this.opts.readyTimeoutMs ?? 30_000);
    const retryDelay = this.opts.retryDelayMs ?? 300;
    let channel = this.spawnChannel();
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (this.stopped) {
        await channel.close();
        throw new DesktopError('aborted', 'desktop stopped while its channel was opening');
      }
      try {
        await channel.request({ op: 'hello', timeoutMs: 20_000 });
        return channel;
      } catch (e) {
        lastError = e;
        if (this.stopped) continue;
        // The display may still be coming up (daemon alive, xdotool failing) or
        // the exec itself may have died; only the latter needs a fresh process.
        if (e instanceof DesktopError && e.desktopCode === 'channel_closed') {
          channel = this.spawnChannel();
        }
        await new Promise((r) => setTimeout(r, retryDelay));
      }
    }
    await channel.close();
    throw new DesktopError(
      'host_failed',
      `desktop did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  async openVnc(mode: 'view' | 'control'): Promise<Duplex> {
    const port = mode === 'view' ? VNC_VIEW_PORT : VNC_CONTROL_PORT;
    const proc = this.spawnExec(['socat', 'STDIO', `TCP:127.0.0.1:${port}`]);
    const duplex = new Duplex({
      read: () => proc.stdout.resume(),
      write: (chunk: Buffer, _enc, cb) => {
        proc.stdin.write(chunk, cb);
      },
      final: (cb) => {
        proc.stdin.end(cb);
      },
      destroy: (err, cb) => {
        proc.kill();
        cb(err);
      },
    });
    proc.stdout.on('data', (c: Buffer) => {
      if (!duplex.push(c)) proc.stdout.pause();
    });
    proc.stdout.on('end', () => duplex.push(null));
    // A dying socat surfaces as EPIPE on stdin / a read error on stdout; unhandled it crashes the process.
    proc.stdin.on('error', (e) => duplex.destroy(e));
    proc.stdout.on('error', (e) => duplex.destroy(e));
    proc.onExit(() => duplex.destroy());
    return duplex;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const c of this.channels) await c.close();
    for (const p of this.procs) p.kill();
    this.procs.clear();
    this.channels.clear();
    await this.docker(['rm', '-f', this.id]);
  }
}
