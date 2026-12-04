// Fly-specific behaviour over the mock client: the downgrades the plan requires to be honest.
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createFlyMachinesSandboxProvider, FLY_API_TOKEN_REF } from '../index';
import { memorySecrets, recordingLogger, specOf, TOKEN } from './helpers';
import { createMockFly } from './mock-fly';

function over(overrides: Record<string, string> = { app: 'ethos-sandboxes' }) {
  // The opt-in every run needs: Fly enforces no egress (`assertEgress`, src/map.ts).
  const config = { acceptUnfilteredEgress: 'true', ...overrides };
  const mock = createMockFly();
  const logger = recordingLogger();
  const provider = createFlyMachinesSandboxProvider(
    { config, secrets: memorySecrets({ [FLY_API_TOKEN_REF]: TOKEN }), logger },
    { client: mock.factory },
  );
  return { provider, mock, logger };
}
const methods = (m: ReturnType<typeof createMockFly>) => m.calls.map((c) => c.method);

describe('fly-machines provider', () => {
  it('create makes a volume, mounts it at /workspace and carries the tags', async () => {
    const { provider, mock } = over({ app: 'ethos-sandboxes', volumeSizeGb: '9', region: 'iad' });
    await provider.create(specOf());
    const vol = mock.calls.find((c) => c.method === 'createVolume')?.args[0];
    expect(vol).toMatchObject({ size_gb: 9, region: 'iad' });
    const m = mock.calls.find((c) => c.method === 'createMachine')?.args[0];
    expect(m).toMatchObject({
      region: 'iad',
      config: {
        mounts: [{ path: '/workspace' }],
        metadata: { 'ethos.deployment': 'd1' },
        guest: { cpus: 1, memory_mb: 1024 },
      },
    });
    expect(JSON.stringify(m)).not.toMatch(/"env"/);
  });

  it('create refuses a region pin that conflicts with the configured region, before any call', async () => {
    const { provider, mock } = over({ app: 'a', region: 'iad' });
    await expect(provider.create(specOf({ region: 'fra' }))).rejects.toMatchObject({
      code: 'region',
    });
    expect(mock.calls).toEqual([]);
  });

  it('create removes the volume when the machine fails to come up', async () => {
    const { provider, mock } = over();
    mock.client.createMachine = async () => {
      throw new Error('boom');
    };
    await expect(provider.create(specOf())).rejects.toBeInstanceOf(SandboxProviderError);
    expect(mock.volumes.size).toBe(0);
  });

  it('a suspend that fails downgrades to a stop and says so', async () => {
    const { provider, mock, logger } = over();
    mock.faults.suspendFails = true;
    const h = await provider.create(specOf());
    const r = await provider.hibernate(h, 'memory');
    expect(r.performed).toBe('filesystem');
    expect(await provider.status(h)).toBe('hibernated');
    expect(logger.lines.some((l) => l.level === 'warn')).toBe(true);
    expect((await provider.restore(r.handle, specOf())).processesPreserved).toBe(false);
  });

  it('a memory box over 2 GB is stopped, never suspended', async () => {
    const { provider, mock } = over();
    const h = await provider.create(specOf({ cpu: 2, memoryMb: 4096 }));
    expect((await provider.hibernate(h, 'memory')).performed).toBe('filesystem');
    expect(methods(mock)).not.toContain('suspendMachine');
  });

  it('a cold boot after suspend reports processesPreserved: false (the silent downgrade)', async () => {
    const { provider, mock, logger } = over();
    const h = await provider.create(specOf());
    expect((await provider.hibernate(h, 'memory')).performed).toBe('memory');
    mock.faults.coldBoot = true;
    const r = await provider.restore(h, specOf());
    expect(r.processesPreserved).toBe(false);
    expect(r.handle.providerId).toBe(h.providerId);
    expect(logger.lines.some((l) => /cold boot/.test(l.msg))).toBe(true);
  });

  it('a normal resume reports processesPreserved: true', async () => {
    const { provider } = over();
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'memory');
    expect((await provider.restore(h, specOf())).processesPreserved).toBe(true);
  });

  it('a held lease stops the hibernate before anything is suspended', async () => {
    const { provider, mock } = over();
    const h = await provider.create(specOf());
    mock.faults.leaseHeld = true;
    await expect(provider.hibernate(h, 'memory')).rejects.toMatchObject({
      code: 'busy',
      retryable: true,
    });
    expect(methods(mock)).not.toContain('suspendMachine');
    expect(await provider.status(h)).toBe('running');
  });

  it('destroy deletes the machine and its volume, and is idempotent', async () => {
    const { provider, mock } = over();
    const h = await provider.create(specOf());
    await provider.destroy(h);
    expect(mock.volumes.size).toBe(0);
    expect(await provider.status(h)).toBe('gone');
    await expect(provider.destroy(h)).resolves.toBeUndefined();
  });

  it('list never returns a box that lacks the tags, even if the server ignores the query', async () => {
    const { provider, mock } = over();
    await provider.create(specOf());
    await provider.create(specOf({ tags: { 'ethos.deployment': 'other' } }));
    mock.faults.listIgnoresQuery = true;
    const boxes = await provider.list({ 'ethos.deployment': 'd1' });
    expect(boxes).toHaveLength(1);
    expect(boxes[0]?.tags).toEqual({ 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' });
  });

  it('list hides the adapter marker key and a malformed machine is refused', async () => {
    const { provider, mock } = over();
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'memory');
    const [box] = await provider.list({});
    expect(box?.state).toBe('hibernated');
    expect(Object.keys(box?.tags ?? {})).not.toContain('ethos.fly.boot_id');
    mock.faults.malformedMachine = true;
    await expect(provider.status(h)).rejects.toMatchObject({ code: 'unknown' });
  });

  it('files round-trip and a relative path means the workspace', async () => {
    const { provider } = over();
    const h = await provider.create(specOf());
    await provider.writeFile(h, 'notes/a.txt', new TextEncoder().encode('hello'));
    expect(new TextDecoder().decode(await provider.readFile(h, '/workspace/notes/a.txt'))).toBe(
      'hello',
    );
    await expect(provider.readFile(h, 'missing.txt')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('exec defaults cwd to the workspace and carries env per call', async () => {
    const { provider, mock } = over();
    const h = await provider.create(specOf());
    for await (const _ of provider.exec(h, 'echo ok', { env: { A: '1' } })) {
      // drained
    }
    const call = mock.calls.find((c) => c.method === 'exec');
    expect(call?.args[1]).toMatchObject({ cwd: '/workspace', env: { A: '1' }, timeoutSec: 600 });
  });
});
