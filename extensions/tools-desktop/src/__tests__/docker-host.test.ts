import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DesktopError } from '../errors';
import {
  buildDesktopRunArgs,
  containerNameFor,
  DockerDesktopHost,
  type ExecFn,
  type SpawnedProcess,
  type SpawnFn,
} from '../host/docker-host';
import type { DesktopStartSpec } from '../host/types';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE = `registry.example/ethos-desktop@${DIGEST}`;

const spec: DesktopStartSpec = {
  sessionKey: 'cli:alice:main',
  image: IMAGE,
  resolution: { width: 1280, height: 800 },
  network: 'none',
  limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
  variant: 'base',
};

const hash = createHash('sha256').update(spec.sessionKey).digest('hex').slice(0, 16);

describe('buildDesktopRunArgs', () => {
  it('equals the D6 argv exactly', () => {
    expect(buildDesktopRunArgs(spec)).toEqual([
      'run',
      '-d',
      '--name',
      `ethos-desktop-${hash}`,
      '--label',
      'ethos.desktop=1',
      '--label',
      `ethos.session=${hash}`,
      '--network',
      'none',
      '--memory',
      '2048m',
      '--memory-swap',
      '2048m',
      '--cpus',
      '2',
      '--pids-limit',
      '512',
      '--shm-size',
      '512m',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--user',
      '1000:1000',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=256m',
      '--pull=never',
      '-e',
      'DESKTOP_W=1280',
      '-e',
      'DESKTOP_H=800',
      '--',
      IMAGE,
    ]);
  });

  it('never mounts, publishes ports or joins a network, even in proxy mode', () => {
    const args = buildDesktopRunArgs({ ...spec, network: 'proxy' });
    expect(args).not.toContain('-v');
    expect(args).not.toContain('--volume');
    expect(args).not.toContain('-p');
    expect(args).not.toContain('--publish');
    expect(args).not.toContain('--privileged');
    expect(args.slice(args.indexOf('--network'), args.indexOf('--network') + 2)).toEqual([
      '--network',
      'none',
    ]);
  });

  it('throws on an image that is not digest-pinned', () => {
    for (const image of [
      'ethos-desktop:latest',
      'ethos-desktop',
      `sha256:${'b'.repeat(64)}`,
      'foo@sha256:',
      `foo@sha256:${'b'.repeat(63)}`,
      `foo@sha256:${'B'.repeat(64)}`,
      `foo@sha256:${'b'.repeat(64)}x`,
      `-foo@sha256:${'b'.repeat(64)}`,
    ]) {
      expect(() => buildDesktopRunArgs({ ...spec, image })).toThrowError(DesktopError);
    }
  });

  it('derives a stable container name from the session key hash', () => {
    expect(containerNameFor('cli:alice:main')).toBe(`ethos-desktop-${hash}`);
    expect(containerNameFor('cli:bob:main')).not.toBe(containerNameFor('cli:alice:main'));
  });
});

function fakeProc(): SpawnedProcess & {
  toChild: PassThrough;
  fromChild: PassThrough;
  killed: boolean;
  exit(): void;
} {
  const ee = new EventEmitter();
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const p = {
    stdin: toChild,
    stdout: fromChild,
    stderr: new PassThrough(),
    toChild,
    fromChild,
    killed: false,
    kill() {
      p.killed = true;
      fromChild.end();
    },
    onExit(cb: (code: number | null) => void) {
      ee.on('exit', cb);
    },
    exit() {
      ee.emit('exit', 0);
      fromChild.end();
    },
  };
  return p;
}

function setup(
  execImpl?: (argv: readonly string[]) => { code: number; stdout?: string; stderr?: string },
) {
  const execCalls: Array<readonly string[]> = [];
  const spawnCalls: Array<{ bin: string; argv: readonly string[] }> = [];
  const procs: Array<ReturnType<typeof fakeProc>> = [];
  const exec: ExecFn = async (_bin, argv) => {
    execCalls.push(argv);
    const r = execImpl?.(argv) ?? { code: 0 };
    return { code: r.code, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const spawn: SpawnFn = (bin, argv) => {
    spawnCalls.push({ bin, argv });
    const p = fakeProc();
    procs.push(p);
    return p;
  };
  const host = new DockerDesktopHost({ dockerBin: '/usr/bin/docker', exec, spawn });
  return { host, execCalls, spawnCalls, procs };
}

describe('DockerDesktopHost', () => {
  it('start removes any stale container of the same name, then runs D6 args', async () => {
    const { host, execCalls } = setup();
    const handle = await host.start(spec);
    expect(handle.id).toBe(`ethos-desktop-${hash}`);
    expect(execCalls[0]).toEqual(['rm', '-f', `ethos-desktop-${hash}`]);
    expect(execCalls[1]).toEqual(buildDesktopRunArgs(spec));
  });

  it('start surfaces docker failures as host_failed', async () => {
    const { host } = setup((argv) =>
      argv[0] === 'run' ? { code: 125, stderr: 'no such image' } : { code: 0 },
    );
    const err = await host.start(spec).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopError);
    expect(err instanceof DesktopError ? err.desktopCode : undefined).toBe('host_failed');
    expect(err instanceof DesktopError ? err.cause : '').toContain('no such image');
  });

  it('prefixes -H <host> to every docker call when a docker host is configured', async () => {
    const execCalls: Array<readonly string[]> = [];
    const host = new DockerDesktopHost({
      dockerBin: 'docker',
      dockerHost: 'tcp://10.0.0.5:2375',
      exec: async (_b, argv) => {
        execCalls.push(argv);
        return { code: 0, stdout: '', stderr: '' };
      },
      spawn: () => fakeProc(),
    });
    await host.start(spec);
    expect(execCalls.every((a) => a[0] === '-H' && a[1] === 'tcp://10.0.0.5:2375')).toBe(true);
  });

  it('openChannel runs docker exec -i ... desktopd and retries hello until the display is up', async () => {
    const { host, spawnCalls, procs } = setup();
    const handle = await host.start(spec);
    const opening = handle.openChannel();
    await new Promise((r) => setImmediate(r));
    expect(spawnCalls[0]).toEqual({
      bin: '/usr/bin/docker',
      argv: ['exec', '-i', `ethos-desktop-${hash}`, 'node', '/opt/ethos/desktopd.js'],
    });
    const proc = procs[0];
    if (!proc) throw new Error('no process');
    let sent = '';
    proc.toChild.on('data', (c: Buffer) => {
      sent += c.toString();
      for (const line of sent.split('\n').filter(Boolean)) {
        const req: unknown = JSON.parse(line);
        const id = typeof req === 'object' && req !== null && 'id' in req ? req.id : undefined;
        proc.fromChild.write(`${JSON.stringify({ id, ok: true, v: 1 })}\n`);
      }
      sent = '';
    });
    // First hello was already written before the listener attached; resend path is the retry timer.
    const channel = await opening;
    expect(typeof channel.request).toBe('function');
    await channel.close();
    expect(proc.killed).toBe(true);
  });

  it('openChannel passes --eval only for eval sessions', async () => {
    const { host, spawnCalls } = setup();
    const handle = await host.start({ ...spec, eval: true });
    const opening = handle.openChannel().catch((e: unknown) => e);
    await new Promise((r) => setImmediate(r));
    expect(spawnCalls[0]?.argv.at(-1)).toBe('--eval');
    await handle.stop();
    const result = await opening;
    expect(result instanceof DesktopError ? result.desktopCode : undefined).toBe('aborted');
  });

  it('openChannel passes --proxy for network: proxy and still runs the container with --network none', async () => {
    const { host, spawnCalls, execCalls } = setup();
    const handle = await host.start({ ...spec, network: 'proxy' });
    const opening = handle.openChannel().catch((e: unknown) => e);
    await new Promise((r) => setImmediate(r));
    expect(spawnCalls[0]?.argv.slice(-2)).toEqual(['/opt/ethos/desktopd.js', '--proxy']);
    const run = execCalls.find((argv) => argv.includes('run'));
    expect(run?.join(' ')).toContain('--network none');
    await handle.stop();
    await opening;
  });

  it('openVnc execs socat to the view-only (5900) or control (5901) server and pipes bytes', async () => {
    const { host, spawnCalls, procs } = setup();
    const handle = await host.start(spec);
    const view = await handle.openVnc('view');
    const control = await handle.openVnc('control');
    expect(spawnCalls[0]?.argv).toEqual([
      'exec',
      '-i',
      `ethos-desktop-${hash}`,
      'socat',
      'STDIO',
      'TCP:127.0.0.1:5900',
    ]);
    expect(spawnCalls[1]?.argv.at(-1)).toBe('TCP:127.0.0.1:5901');
    const got: Buffer[] = [];
    view.on('data', (c: Buffer) => got.push(c));
    procs[0]?.fromChild.write(Buffer.from('RFB 003.008\n'));
    await new Promise((r) => setImmediate(r));
    expect(Buffer.concat(got).toString()).toBe('RFB 003.008\n');
    const written: Buffer[] = [];
    procs[1]?.toChild.on('data', (c: Buffer) => written.push(c));
    control.write(Buffer.from([5, 0, 0, 1, 0, 2]));
    await new Promise((r) => setImmediate(r));
    expect([...Buffer.concat(written)]).toEqual([5, 0, 0, 1, 0, 2]);
    view.destroy();
    await new Promise((r) => setImmediate(r));
    expect(procs[0]?.killed).toBe(true);
  });

  it('openVnc destroys the duplex with the error when the child pipes error (no unhandled EPIPE)', async () => {
    const { host, procs } = setup();
    const handle = await host.start(spec);
    const duplex = await handle.openVnc('view');
    const errors: Error[] = [];
    duplex.on('error', (e) => errors.push(e));
    procs[0]?.toChild.emit('error', new Error('write EPIPE'));
    await new Promise((r) => setImmediate(r));
    expect(duplex.destroyed).toBe(true);
    expect(errors.map((e) => e.message)).toEqual(['write EPIPE']);
    expect(procs[0]?.killed).toBe(true);
  });

  it('labels the container with its owning manager when the spec names one', () => {
    const argv = buildDesktopRunArgs({ ...spec, owner: 'h:42:1000' });
    expect(argv).toContain('ethos.owner=h:42:1000');
    expect(buildDesktopRunArgs(spec).some((a) => a.startsWith('ethos.owner='))).toBe(false);
  });

  it('forgets a channel once it closes', async () => {
    const { host, procs } = setup();
    const handle = await host.start(spec);
    const opening = handle.openChannel();
    await new Promise((r) => setImmediate(r));
    const proc = procs[0];
    if (!proc) throw new Error('no process');
    proc.toChild.on('data', (c: Buffer) => {
      for (const line of c.toString().split('\n').filter(Boolean)) {
        const req: unknown = JSON.parse(line);
        const id = typeof req === 'object' && req !== null && 'id' in req ? req.id : undefined;
        proc.fromChild.write(`${JSON.stringify({ id, ok: true, v: 1 })}\n`);
      }
    });
    const channel = await opening;
    const tracked = (handle as unknown as { channels: Set<unknown> }).channels;
    expect(tracked.size).toBe(1);
    await channel.close();
    expect(tracked.size).toBe(0);
  });

  it('stop removes the container, kills spawned processes and is idempotent', async () => {
    const { host, execCalls, procs } = setup();
    const handle = await host.start(spec);
    await handle.openVnc('view');
    await handle.stop();
    await handle.stop();
    expect(execCalls.filter((a) => a[0] === 'rm' && a[1] === '-f')).toHaveLength(2); // stale + stop
    expect(execCalls.at(-1)).toEqual(['rm', '-f', `ethos-desktop-${hash}`]);
    expect(procs[0]?.killed).toBe(true);
  });

  it('listOwned filters on the ethos.desktop=1 label', async () => {
    const { host, execCalls } = setup((argv) =>
      argv[0] === 'ps'
        ? {
            code: 0,
            stdout:
              'ethos-desktop-aaa\thost:42:1000\t2026-11-28 10:00:00 +0000 UTC\nethos-desktop-bbb\t\t\n',
          }
        : { code: 0 },
    );
    expect(await host.listOwned()).toEqual([
      { name: 'ethos-desktop-aaa', owner: 'host:42:1000', createdAtMs: Date.UTC(2026, 10, 28, 10) },
      { name: 'ethos-desktop-bbb' },
    ]);
    expect(execCalls[0]).toEqual([
      'ps',
      '-a',
      '--filter',
      'label=ethos.desktop=1',
      '--format',
      '{{.Names}}\t{{.Label "ethos.owner"}}\t{{.CreatedAt}}',
    ]);
  });
});
