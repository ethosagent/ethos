// Exact argv per method, and the hardening flags each pinned by one case. A fake `docker` answers,
// so these run without a daemon (the live check is provider.docker.test.ts).
import type { SandboxHandle } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { ownerOpenEgress } from '@ethosagent/execution-sandbox';
import { describe, expect, it } from 'vitest';
import { DOCKER_BOX_CAPABILITIES, DockerRunError } from '../index';
import { drain, fail, NAME, ok, providerWith, specOf } from './helpers';

const H: SandboxHandle = { providerId: NAME };
const INSPECT = [
  'inspect',
  '--format',
  '{{.State.Status}}|{{index .Config.Labels "ethos.sandbox"}}',
  NAME,
];
const CREATE_ARGV = [
  'run',
  '-d',
  '--init',
  '--name',
  NAME,
  '--label',
  'ethos.sandbox=managed',
  '--label',
  'ethos.deployment=dep1',
  '--label',
  'ethos.workspace=ws1',
  '--label',
  'ethos.row=row1',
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
  '--cap-drop',
  'ALL',
  '--security-opt',
  'no-new-privileges',
  '--entrypoint',
  'sleep',
  '--',
  'ubuntu:24.04',
  'infinity',
];

describe('create', () => {
  it('runs one detached, labelled, hardened container and makes the workspace root', async () => {
    const { provider, calls } = providerWith();
    const h = await provider.create(specOf());
    expect(h).toEqual({ providerId: NAME });
    expect(calls.map((c) => c.args)).toEqual([
      CREATE_ARGV,
      ['exec', NAME, 'mkdir', '-p', '/workspace'],
    ]);
  });

  const flags = (args: string[]) => args.join(' ');

  it('never mounts anything, the docker socket included, and is never privileged', async () => {
    const { provider, calls } = providerWith();
    await provider.create(specOf());
    const argv = calls[0]?.args ?? [];
    for (const banned of [
      '-v',
      '--volume',
      '--mount',
      '--privileged',
      '--pid',
      '--ipc',
      '--userns',
      '--device',
      '--cap-add',
      '--volumes-from',
      '--security-opt=seccomp=unconfined',
    ])
      expect(argv).not.toContain(banned);
    expect(flags(argv)).not.toMatch(/docker\.sock|:\/|--mount/);
  });

  it('drops every capability and adds none back', async () => {
    const { provider, calls } = providerWith();
    await provider.create(specOf());
    const a = calls[0]?.args ?? [];
    expect(a.slice(a.indexOf('--cap-drop'), a.indexOf('--cap-drop') + 2)).toEqual([
      '--cap-drop',
      'ALL',
    ]);
    expect(a).not.toContain('--cap-add');
  });

  it('sets no-new-privileges', async () => {
    const { provider, calls } = providerWith();
    await provider.create(specOf());
    const a = calls[0]?.args ?? [];
    expect(a[a.indexOf('--security-opt') + 1]).toBe('no-new-privileges');
  });

  it('caps memory (swap equal), cpu and pids from the spec', async () => {
    const { provider, calls } = providerWith();
    await provider.create(specOf({ memoryMb: 512, cpu: 0.5 }));
    const a = calls[0]?.args ?? [];
    expect(a.slice(a.indexOf('--memory'), a.indexOf('--memory') + 4)).toEqual([
      '--memory',
      '512m',
      '--memory-swap',
      '512m',
    ]);
    expect(a[a.indexOf('--cpus') + 1]).toBe('0.5');
    expect(a[a.indexOf('--pids-limit') + 1]).toBe('512');
  });

  it('maps egress block to network none and the owner open plan to the default bridge', async () => {
    const block = providerWith();
    await block.provider.create(specOf({ egress: { mode: 'block', honoured: true } }));
    const b = block.calls[0]?.args ?? [];
    expect(b[b.indexOf('--network') + 1]).toBe('none');
    const open = providerWith();
    await open.provider.create(specOf({ egress: ownerOpenEgress() }));
    const o = open.calls[0]?.args ?? [];
    expect(o[o.indexOf('--network') + 1]).toBe('bridge');
  });

  it('refuses an open plan that is not the owner opt-in (docker cannot deny the metadata floor)', async () => {
    const { provider, calls } = providerWith();
    await expect(
      provider.create(specOf({ egress: { mode: 'open', honoured: true } })),
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(calls).toEqual([]);
  });

  it.each(['allowHosts', 'allowCidrs'] as const)(
    'refuses egress %s it cannot enforce, running nothing',
    async (mode) => {
      const { provider, calls } = providerWith();
      await expect(
        provider.create(
          specOf({ egress: { mode, hosts: ['a.com'], cidrs: ['1.2.3.0/24'], honoured: true } }),
        ),
      ).rejects.toMatchObject({ code: 'unsupported' });
      expect(calls).toEqual([]);
    },
  );

  it('refuses an open plan that still carries deny entries (it cannot deny)', async () => {
    const { provider, calls } = providerWith();
    await expect(
      provider.create(
        specOf({ egress: { mode: 'open', deny: ['169.254.169.254/32'], honoured: true } }),
      ),
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(calls).toEqual([]);
  });

  it('requires a digest-pinned image when configured, and accepts one', async () => {
    const pinned = `ubuntu@sha256:${'b'.repeat(64)}`;
    const strict = providerWith(undefined, { requireDigest: true });
    await expect(strict.provider.create(specOf({ template: 'ubuntu:24.04' }))).rejects.toThrow(
      /digest/,
    );
    expect(strict.calls).toEqual([]);
    await strict.provider.create(specOf({ template: pinned }));
    expect(strict.calls[0]?.args).toContain(pinned);
  });

  it('removes the container when the workspace root cannot be made', async () => {
    const { provider, calls } = providerWith((a) =>
      a[0] === 'exec' ? fail('mkdir: denied') : undefined,
    );
    await expect(provider.create(specOf())).rejects.toBeInstanceOf(SandboxProviderError);
    expect(calls.map((c) => c.args[0])).toEqual(['run', 'exec', 'inspect', 'rm']);
    expect(calls.at(-1)?.args).toEqual(['rm', '-f', '-v', NAME]);
  });

  it('maps a stopped daemon to retryable unavailable', async () => {
    const { provider } = providerWith(() =>
      fail('Cannot connect to the Docker daemon at unix:///x. Is the docker daemon running?'),
    );
    await expect(provider.create(specOf())).rejects.toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
  });

  it('refuses a region pin, which a local daemon cannot honour', async () => {
    const { provider } = providerWith();
    await expect(provider.create(specOf({ region: 'eu' }))).rejects.toMatchObject({
      code: 'region',
    });
  });
});

describe('exec', () => {
  it('streams stdout, stderr and a final exit chunk through one docker exec', async () => {
    const { provider, calls } = providerWith((a, o) => {
      if (a[0] !== 'exec') return undefined;
      o.onStdout?.(Buffer.from('out'));
      o.onStderr?.(Buffer.from('err'));
      return { exitCode: 3 };
    });
    const chunks = await drain(provider.exec(H, 'echo hi', { env: {} }));
    expect(chunks).toEqual([
      { stream: 'stdout', data: 'out' },
      { stream: 'stderr', data: 'err' },
      { stream: 'exit', code: 3 },
    ]);
    expect(calls.map((c) => c.args)).toEqual([
      INSPECT,
      [
        'exec',
        '-w',
        '/workspace',
        '-e',
        `ETHOS_EXEC_ID=${'a'.repeat(32)}`,
        NAME,
        'sh',
        '-c',
        'echo hi',
      ],
    ]);
  });

  it('passes cwd, per-call env and stdin, and the command as one argv word with no host shell', async () => {
    const { provider, calls } = providerWith();
    const cmd = 'echo "$X"; rm -rf / # $(touch /tmp/pwn)';
    await drain(
      provider.exec(H, cmd, {
        env: { X: 'a b;c' },
        cwd: '/workspace/repo',
        stdin: 'in',
        timeoutMs: 5000,
      }),
    );
    const exec = calls.find((c) => c.args[0] === 'exec');
    expect(exec?.args).toEqual([
      'exec',
      '-i',
      '-w',
      '/workspace/repo',
      '-e',
      `ETHOS_EXEC_ID=${'a'.repeat(32)}`,
      '-e',
      'X=a b;c',
      NAME,
      'sh',
      '-c',
      cmd,
    ]);
    expect(exec?.opts.stdin).toBe('in');
    expect(exec?.opts.timeoutMs).toBe(5000);
  });

  it('checks the label once per box, not on every exec', async () => {
    const { provider, calls } = providerWith();
    await drain(provider.exec(H, 'a', { env: {} }));
    await drain(provider.exec(H, 'b', { env: {} }));
    expect(calls.filter((c) => c.args[0] === 'inspect')).toHaveLength(1);
  });

  it('kills the tagged in-box process and throws when the timeout fires', async () => {
    const { provider, calls } = providerWith((a) => {
      if (a[0] === 'exec' && a[1] === '-w') throw new DockerRunError('timeout', 'timed out');
      return undefined;
    });
    await expect(drain(provider.exec(H, 'sleep 99', { env: {}, timeoutMs: 10 }))).rejects.toThrow(
      /timed out/,
    );
    const kill = calls.at(-1)?.args ?? [];
    expect(kill.slice(0, 4)).toEqual(['exec', NAME, 'sh', '-c']);
    expect(kill[4]).toContain('/proc');
    expect(kill.slice(5)).toEqual(['sh', 'a'.repeat(32)]);
  });

  it('refuses a box that is not ours', async () => {
    const { provider, calls } = providerWith((a) =>
      a[0] === 'inspect' ? ok('running|\n') : undefined,
    );
    await expect(drain(provider.exec(H, 'id', { env: {} }))).rejects.toThrow(/not an Ethos box/);
    expect(calls.map((c) => c.args[0])).toEqual(['inspect']);
  });
});

describe('lifecycle', () => {
  it('hibernate is docker stop and reports filesystem even when memory was asked', async () => {
    const { provider, calls } = providerWith();
    const r = await provider.hibernate(H, 'memory');
    expect(r).toEqual({ handle: H, performed: 'filesystem' });
    expect(calls.at(-1)?.args).toEqual(['stop', '-t', '10', NAME]);
  });

  it('restore is docker start and says processes were lost', async () => {
    const { provider, calls } = providerWith();
    const r = await provider.restore(H, specOf());
    expect(r).toEqual({ handle: H, processesPreserved: false });
    expect(calls.at(-1)?.args).toEqual(['start', NAME]);
  });

  it('restore of a removed box is not_found', async () => {
    const { provider } = providerWith((a) =>
      a[0] === 'inspect' ? fail('Error: No such object: x') : undefined,
    );
    await expect(provider.restore(H, specOf())).rejects.toMatchObject({ code: 'not_found' });
  });

  it.each([
    ['running', 'running'],
    ['exited', 'hibernated'],
    ['created', 'hibernated'],
    ['paused', 'hibernated'],
    ['dead', 'gone'],
  ])('status maps docker %s to %s', async (docker, want) => {
    const { provider, calls } = providerWith((a) =>
      a[0] === 'inspect' ? ok(`${docker}|managed\n`) : undefined,
    );
    expect(await provider.status(H)).toBe(want);
    expect(calls[0]?.args).toEqual(INSPECT);
  });

  it('status of a missing or unlabelled container is gone', async () => {
    const missing = providerWith((a) =>
      a[0] === 'inspect' ? fail('Error: No such object') : undefined,
    );
    expect(await missing.provider.status(H)).toBe('gone');
    const other = providerWith((a) => (a[0] === 'inspect' ? ok('running|\n') : undefined));
    expect(await other.provider.status(H)).toBe('gone');
  });

  it('destroy is docker rm -f -v after the label check', async () => {
    const { provider, calls } = providerWith();
    await provider.destroy(H);
    expect(calls.map((c) => c.args)).toEqual([INSPECT, ['rm', '-f', '-v', NAME]]);
  });

  it('destroy of a box that is already gone succeeds and removes nothing', async () => {
    const { provider, calls } = providerWith((a) =>
      a[0] === 'inspect' ? fail('Error: No such object') : undefined,
    );
    await expect(provider.destroy(H)).resolves.toBeUndefined();
    expect(calls.map((c) => c.args[0])).toEqual(['inspect']);
  });

  it('destroy refuses a container that carries no Ethos label', async () => {
    const { provider, calls } = providerWith((a) =>
      a[0] === 'inspect' ? ok('running|\n') : undefined,
    );
    await expect(provider.destroy(H)).rejects.toThrow(/not an Ethos box/);
    expect(calls.some((c) => c.args[0] === 'rm')).toBe(false);
  });

  it('destroy forgets the label check, so a re-used name is checked again', async () => {
    const { provider, calls } = providerWith();
    await drain(provider.exec(H, 'a', { env: {} }));
    await provider.destroy(H);
    await drain(provider.exec(H, 'b', { env: {} }));
    expect(calls.filter((c) => c.args[0] === 'inspect')).toHaveLength(3);
  });
});

describe('list', () => {
  const ID1 = '1'.repeat(64);
  const row = JSON.stringify({
    Name: `/${NAME}`,
    Created: '2026-12-01T10:00:00.123456789Z',
    State: { Status: 'exited' },
    Config: {
      Labels: { 'ethos.sandbox': 'managed', 'ethos.row': 'row1', 'ethos.deployment': 'dep1' },
    },
  });

  it('asks docker ps for the managed label plus every wanted tag, then inspects the ids', async () => {
    const { provider, calls } = providerWith((a) => {
      if (a[0] === 'ps') return ok(`${ID1}\n`);
      if (a[0] === 'inspect') return ok(`${row}\n`);
      return undefined;
    });
    const rows = await provider.list({ 'ethos.row': 'row1' });
    expect(calls.map((c) => c.args)).toEqual([
      [
        'ps',
        '-a',
        '-q',
        '--no-trunc',
        '--filter',
        'label=ethos.sandbox=managed',
        '--filter',
        'label=ethos.row=row1',
      ],
      ['inspect', '--format', '{{json .}}', ID1],
    ]);
    expect(rows).toEqual([
      {
        handle: { providerId: NAME },
        tags: { 'ethos.row': 'row1', 'ethos.deployment': 'dep1' },
        state: 'hibernated',
        createdAt: Date.parse('2026-12-01T10:00:00.123Z'),
      },
    ]);
  });

  it('drops a row that lacks the wanted tag or the managed label (filter ignored)', async () => {
    const stray = JSON.stringify({
      Name: '/ethos-box-' + 'c'.repeat(32),
      Created: '2026-12-01T10:00:00Z',
      State: { Status: 'running' },
      Config: { Labels: { 'ethos.row': 'other', 'ethos.sandbox': 'managed' } },
    });
    const unlabelled = JSON.stringify({
      Name: `/${NAME}`,
      Created: '2026-12-01T10:00:00Z',
      State: { Status: 'running' },
      Config: { Labels: { 'ethos.row': 'row1' } },
    });
    const { provider } = providerWith((a) => {
      if (a[0] === 'ps') return ok(`${ID1}\n${'2'.repeat(64)}\n`);
      if (a[0] === 'inspect') return ok(`${stray}\n${unlabelled}\n`);
      return undefined;
    });
    expect(await provider.list({ 'ethos.row': 'row1' })).toEqual([]);
  });

  it('runs no inspect when nothing matches', async () => {
    const { provider, calls } = providerWith((a) => (a[0] === 'ps' ? ok('') : undefined));
    expect(await provider.list({})).toEqual([]);
    expect(calls).toHaveLength(1);
  });
});

describe('files', () => {
  it('readFile is docker exec cat -- path and returns the bytes', async () => {
    const { provider, calls } = providerWith((a) => (a[0] === 'exec' ? ok('bytes') : undefined));
    const data = await provider.readFile(H, '/workspace/a b.txt');
    expect(Buffer.from(data).toString()).toBe('bytes');
    expect(calls.at(-1)?.args).toEqual(['exec', NAME, 'cat', '--', '/workspace/a b.txt']);
  });

  it('readFile of a missing file is not_found', async () => {
    const { provider } = providerWith((a) =>
      a[0] === 'exec' ? fail('cat: x: No such file or directory') : undefined,
    );
    await expect(provider.readFile(H, '/x')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('writeFile feeds the bytes on stdin; the path is a positional parameter, never in the script', async () => {
    const { provider, calls } = providerWith();
    const path = '/workspace/$(touch pwn);`id`/f';
    await provider.writeFile(H, path, new Uint8Array([1, 2, 3]));
    const last = calls.at(-1);
    expect(last?.args).toEqual([
      'exec',
      '-i',
      NAME,
      'sh',
      '-c',
      'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"',
      'sh',
      path,
    ]);
    expect(last?.opts.stdin).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe('availability and capabilities', () => {
  it('isAvailable is docker info, false when the daemon is down', async () => {
    const up = providerWith(() => ok('27.0.1\n'));
    expect(await up.provider.isAvailable()).toBe(true);
    expect(up.calls[0]?.args).toEqual(['info', '--format', '{{.ServerVersion}}']);
    const down = providerWith(() => fail('Cannot connect to the Docker daemon'));
    expect(await down.provider.isAvailable()).toBe(false);
    // The real CLI exits 0 with an empty version when the daemon is stopped.
    const quiet = providerWith(() => ok(''));
    expect(await quiet.provider.isAvailable()).toBe(false);
  });

  it('declares only what it implements', () => {
    expect(DOCKER_BOX_CAPABILITIES).toMatchObject({
      provider: 'docker',
      hibernate: 'filesystem',
      resumeIdentity: 'same',
      snapshot: false,
      egress: 'onoff',
      egressLive: false,
      stdin: true,
      ports: 'none',
      fork: false,
      credentialProxy: false,
      selfHosted: true,
    });
    const { provider } = providerWith();
    expect(provider.exposePort).toBeUndefined();
    expect(provider.fork).toBeUndefined();
    expect(provider.snapshot).toBeUndefined();
    expect(provider.bindCredentialProxy).toBeUndefined();
  });
});
