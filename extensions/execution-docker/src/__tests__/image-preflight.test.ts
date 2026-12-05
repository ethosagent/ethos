// plan actionable-failures L1.2 / D7 — the image preflight. A configured image
// that is not in the host's local Docker cache fails BEFORE `docker run`, with
// a typed error that carries the one-command fix. `unknown` never blocks.
import { EventEmitter } from 'node:events';
import type { ExecChunk, ExecutionBackendConfig, Logger, SecretsResolver } from '@ethosagent/types';
import { remedyOf } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = { write: () => true, end: () => {} };
  kill(): boolean {
    return true;
  }
}

const spawnCalls: string[][] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((_cmd: string, args: string[]) => {
      spawnCalls.push(args);
      const child = new FakeChild();
      setImmediate(() => child.emit('close', 0));
      return child;
    }),
  };
});

const { DockerExecutionBackend, DockerImageNotPulledError } = await import('../index');

const secrets: SecretsResolver = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};
const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
};
const REF = 'node@sha256:abc123';
const config: ExecutionBackendConfig = { images: { default: REF } };

async function drain(it: AsyncIterable<ExecChunk>): Promise<void> {
  for await (const _ of it) {
    // drain
  }
}

function makeBackend(
  inspectImage: (ref: string) => Promise<'present' | 'missing' | 'unknown'>,
  probeQuota: (image: string, diskMb: number) => Promise<boolean> = async () => false,
  cfg: ExecutionBackendConfig = config,
) {
  return new DockerExecutionBackend(
    { config: cfg, secrets, logger },
    async () => true,
    async () => ({ driver: 'overlay2', backingFilesystem: 'xfs' }),
    probeQuota,
    async () => null,
    undefined,
    inspectImage,
  );
}

const runs = () => spawnCalls.filter((a) => a[0] === 'run');

beforeEach(() => {
  spawnCalls.length = 0;
});

describe('image preflight', () => {
  it('missing: exec rejects with DockerImageNotPulledError and spawns no docker run', async () => {
    const be = makeBackend(async () => 'missing');
    const err = await drain(be.exec('true', {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DockerImageNotPulledError);
    expect(remedyOf(err)).toEqual({
      id: 'DOCKER_IMAGE_NOT_PULLED',
      summary: expect.stringContaining('host'),
      command: `docker pull ${REF}`,
      where: 'host',
      safeToAutoApply: true,
    });
    expect(runs()).toHaveLength(0);
  });

  it('missing: the persistent session exec rejects the same way and spawns no docker run', async () => {
    const be = makeBackend(async () => 'missing');
    const err = await drain(be.spawnSession('p').exec('true', {})).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DockerImageNotPulledError);
    expect((err as { code: string }).code).toBe('DOCKER_IMAGE_NOT_PULLED');
    expect(runs()).toHaveLength(0);
  });

  it('unknown: the run proceeds (D7)', async () => {
    const be = makeBackend(async () => 'unknown');
    await drain(be.exec('true', {}));
    expect(runs()).toHaveLength(1);
  });

  it('present: memoised, so a second exec does not inspect again', async () => {
    const inspect = vi.fn(async () => 'present' as const);
    const be = makeBackend(inspect);
    await drain(be.exec('true', {}));
    await drain(be.exec('true', {}));
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledWith(REF);
    expect(runs()).toHaveLength(2);
  });

  it('missing is never memoised: a later pull is seen', async () => {
    let state: 'missing' | 'present' = 'missing';
    const inspect = vi.fn(async () => state);
    const be = makeBackend(inspect);
    await expect(drain(be.exec('true', {}))).rejects.toBeInstanceOf(DockerImageNotPulledError);
    state = 'present';
    await drain(be.exec('true', {}));
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('missing: the disk-quota probe is never spawned (digest, preflight, THEN quota)', async () => {
    const probe = vi.fn(async () => true);
    const be = makeBackend(async () => 'missing', probe, { ...config, diskMb: 512 });
    await expect(drain(be.exec('true', {}))).rejects.toBeInstanceOf(DockerImageNotPulledError);
    await expect(drain(be.spawnSession('p').exec('true', {}))).rejects.toBeInstanceOf(
      DockerImageNotPulledError,
    );
    expect(probe).not.toHaveBeenCalled();
    expect(spawnCalls.filter((a) => a[0] === 'create')).toHaveLength(0);
  });

  it('an unpinned ref is refused before the image is inspected', async () => {
    const inspect = vi.fn(async () => 'missing' as const);
    const be = makeBackend(inspect, async () => false, { images: { default: 'node:24' } });
    await expect(drain(be.exec('true', {}))).rejects.toMatchObject({ code: 'INVALID_IMAGE_REF' });
    expect(inspect).not.toHaveBeenCalled();
  });

  it('the default quota probe runs `docker create --pull=never`', async () => {
    const be = new DockerExecutionBackend(
      { config: { ...config, diskMb: 512 }, secrets, logger },
      async () => true,
      async () => ({ driver: 'overlay2', backingFilesystem: 'xfs' }),
      undefined,
      async () => null,
      undefined,
      async () => 'present',
    );
    await drain(be.exec('true', {}));
    const create = spawnCalls.find((a) => a[0] === 'create');
    expect(create).toBeDefined();
    expect(create).toContain('--pull=never');
  });
});
