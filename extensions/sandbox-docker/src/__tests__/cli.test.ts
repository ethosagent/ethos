import { describe, expect, it } from 'vitest';
import { DockerSandbox, type ExecResult, type SpawnFn } from '../index';

const PINNED = `swebench/img@sha256:${'a'.repeat(64)}`;

type SpawnCall = {
  args: string[];
  stdin: string | undefined;
  timeoutMs: number;
  signal?: AbortSignal;
};

function recording(): { sandbox: DockerSandbox; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawn: SpawnFn = async (args, stdin, timeoutMs, _name, signal) => {
    calls.push({ args, stdin, timeoutMs, ...(signal !== undefined ? { signal } : {}) });
    const result: ExecResult = { stdout: 'ok', stderr: '', exitCode: 0 };
    return result;
  };
  return { sandbox: new DockerSandbox(spawn), calls };
}

describe('DockerSandbox typed container calls', () => {
  it('createContainer builds a fixed argv: no mounts, no privileges, network none', async () => {
    const { sandbox, calls } = recording();
    await sandbox.createContainer('ethos-x', PINNED);
    expect(calls[0]?.args).toEqual([
      'docker',
      'create',
      '--network',
      'none',
      '--name',
      'ethos-x',
      PINNED,
    ]);
  });

  it('cpOut builds docker cp container:src host-dest and nothing else', async () => {
    const { sandbox, calls } = recording();
    await sandbox.createContainer('cid1', PINNED);
    await sandbox.cpOut('cid1', '/testbed/.', '/homes/w', '/homes');
    expect(calls[1]?.args).toEqual(['docker', 'cp', 'cid1:/testbed/.', '/homes/w']);
  });

  it('removeContainer builds docker rm -f', async () => {
    const { sandbox, calls } = recording();
    await sandbox.createContainer('cid1', PINNED);
    await sandbox.removeContainer('cid1');
    expect(calls[1]?.args).toEqual(['docker', 'rm', '-f', 'cid1']);
  });

  it('listContainerNames builds docker ps -a with one name filter and a names-only format', async () => {
    const { sandbox, calls } = recording();
    await sandbox.listContainerNames('run-7.1');
    expect(calls[0]?.args).toEqual([
      'docker',
      'ps',
      '-a',
      '--filter',
      'name=run-7.1',
      '--format',
      '{{.Names}}',
    ]);
  });

  it('contextEndpoint builds docker context inspect with the endpoint host format', async () => {
    const { sandbox, calls } = recording();
    await sandbox.contextEndpoint();
    expect(calls[0]?.args).toEqual([
      'docker',
      'context',
      'inspect',
      '--format',
      '{{.Endpoints.docker.Host}}',
    ]);
  });

  it.each([
    ['flag smuggled as the image', () => recording().sandbox.createContainer('n', '--privileged')],
    ['flag in the image', () => recording().sandbox.createContainer('n', 'img -v /:/h')],
    ['mount in the container name', () => recording().sandbox.createContainer('n -v /:/h', 'img')],
    ['empty image', () => recording().sandbox.createContainer('n', '')],
    ['flag as container name', () => recording().sandbox.createContainer('--privileged', 'img')],
    [
      'cp with a host-to-container destination',
      () => recording().sandbox.cpOut('c', '/a', 'c2:/etc', '/'),
    ],
    ['cp with a relative host destination', () => recording().sandbox.cpOut('c', '/a', '-r', '/')],
    [
      'cp with a source naming another container',
      () => recording().sandbox.cpOut('c', 'c2:/etc', '/d', '/'),
    ],
    ['cp with a flag as container', () => recording().sandbox.cpOut('-L', '/a', '/d', '/')],
    ['rm with a flag', () => recording().sandbox.removeContainer('-v')],
    ['rm with spaces', () => recording().sandbox.removeContainer('a b')],
    ['ps with a flag as filter', () => recording().sandbox.listContainerNames('--all')],
    ['ps with a second filter', () => recording().sandbox.listContainerNames('x,label=y')],
    ['ps with a filter key', () => recording().sandbox.listContainerNames('status=running')],
    ['ps with an empty filter', () => recording().sandbox.listContainerNames('')],
  ])('refuses %s without spawning', async (_label, call) => {
    await expect(call()).rejects.toThrow(/Invalid/);
  });

  it('spawns nothing for a refused call', async () => {
    const { sandbox, calls } = recording();
    await expect(sandbox.createContainer('n', '--privileged')).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it('exposes no generic cli entry point (image build/load/push, run, exec are unreachable)', () => {
    const sandbox = new DockerSandbox();
    expect('cli' in sandbox).toBe(false);
  });

  it('passes the timeout and abort signal through, with a default timeout', async () => {
    const { sandbox, calls } = recording();
    const controller = new AbortController();
    await sandbox.createContainer('c', PINNED);
    await sandbox.cpOut('c', '/a', '/d', '/d', { timeoutMs: 1234, signal: controller.signal });
    await sandbox.removeContainer('c');
    expect(calls[1]?.timeoutMs).toBe(1234);
    expect(calls[1]?.signal).toBe(controller.signal);
    expect(calls[1]?.stdin).toBeUndefined();
    expect(calls[2]?.timeoutMs).toBe(120_000);
    expect(calls[2]?.signal).toBeUndefined();
  });
});
