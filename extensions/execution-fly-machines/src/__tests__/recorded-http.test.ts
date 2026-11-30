// The provider over the REAL REST client and recorded HTTP fixtures (./fixtures): create, exec,
// suspend, stop, start, wait and the lease 409. The fixtures are written from the Fly docs and
// OpenAPI spec, not captured live (Task 2.5 Step 4 does the live capture), so each pins the wire
// format the adapter sends and the response shapes it narrows.
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createFlyMachinesSandboxProvider, FLY_API_TOKEN_REF } from '../index';
import { memorySecrets, recordingLogger, specOf, TOKEN } from './helpers';
import { type Fixture, fixture as fx, replayFetch } from './replay';

const handle = { providerId: '148e2e2c1c2358' };

function over(fixtures: Fixture[], overrides: Record<string, string> = { app: 'ethos-sandboxes' }) {
  const config = { acceptUnfilteredEgress: 'true', ...overrides };
  const replay = replayFetch(fixtures);
  const logger = recordingLogger();
  const provider = createFlyMachinesSandboxProvider(
    { config, secrets: memorySecrets({ [FLY_API_TOKEN_REF]: TOKEN }), logger },
    { fetch: replay.fetch },
  );
  return { provider, replay, logger };
}

describe('recorded HTTP', () => {
  it('create: volume, machine on that volume with tags, then wait started', async () => {
    const { provider, replay } = over([
      fx('create-volume'),
      fx('create-machine'),
      fx('wait-started'),
    ]);
    const h = await provider.create(specOf());
    expect(h).toEqual({ providerId: '148e2e2c1c2358', region: 'iad' });
    expect(replay.left()).toBe(0);
    // FlyV1 tokens are sent as-is; the request names no env or secret.
    expect(replay.seen[0]?.headers.Authorization).toBe(TOKEN);
    expect(JSON.stringify(replay.seen)).not.toMatch(/"env"/);
  });

  it('create: a Bearer header for a bare token', async () => {
    const replay = replayFetch([fx('create-volume'), fx('create-machine'), fx('wait-started')]);
    const provider = createFlyMachinesSandboxProvider(
      {
        config: { app: 'ethos-sandboxes', acceptUnfilteredEgress: 'true' },
        secrets: memorySecrets({ [FLY_API_TOKEN_REF]: 'fm2_bare' }),
        logger: recordingLogger(),
      },
      { fetch: replay.fetch },
    );
    await provider.create(specOf());
    expect(replay.seen[0]?.headers.Authorization).toBe('Bearer fm2_bare');
  });

  it('create: removes the volume when the machine cannot be created', async () => {
    const failed: Fixture = {
      ...fx('create-machine'),
      response: { status: 422, body: { error: 'bad image', status: 'unknown' } },
    };
    const { provider, replay } = over([fx('create-volume'), failed, fx('delete-volume')]);
    await expect(provider.create(specOf())).rejects.toMatchObject({ code: 'unknown' });
    expect(replay.left()).toBe(0);
  });

  it('exec: wraps cwd and env, returns stdout, stderr and the exit chunk', async () => {
    const { provider } = over([fx('exec-ok')]);
    const chunks = [];
    for await (const c of provider.exec(handle, 'echo hi', { env: { ETHOS_X: '1' } }))
      chunks.push(c);
    expect(chunks).toEqual([
      { stream: 'stdout', data: 'hi\n' },
      { stream: 'stderr', data: 'warn\n' },
      { stream: 'exit', code: 3 },
    ]);
  });

  it('exec: 412 and an oversize reply are typed errors', async () => {
    for (const [name, code] of [
      ['exec-412', 'unavailable'],
      ['exec-413', 'unsupported'],
    ] as const) {
      const { provider } = over([fx(name, { body: '<any>' })]);
      const run = async () => {
        for await (const _ of provider.exec(handle, 'x', { env: {} })) {
          // drained
        }
      };
      await expect(run()).rejects.toMatchObject({ code });
    }
  });

  it('hibernate memory: lease, boot id marker, suspend, wait suspended, release', async () => {
    const { provider, replay } = over([
      fx('get-started'),
      fx('lease-201'),
      fx('exec-bootid-a'),
      fx('set-metadata', { headers: { 'fly-machine-lease-nonce': '5c35f65c9f95' } }),
      fx('suspend', { headers: { 'fly-machine-lease-nonce': '5c35f65c9f95' } }),
      fx('wait-suspended'),
      fx('lease-release', { headers: { 'fly-machine-lease-nonce': '5c35f65c9f95' } }),
    ]);
    const r = await provider.hibernate(handle, 'memory');
    expect(r.performed).toBe('memory');
    expect(replay.left()).toBe(0);
  });

  it('hibernate memory above 2 GB stops instead (suspend needs <= 2 GB)', async () => {
    const { provider, replay } = over([
      fx('get-started-3gb'),
      fx('lease-201'),
      fx('stop', { headers: { 'fly-machine-lease-nonce': '5c35f65c9f95' } }),
      fx('wait-stopped'),
      fx('lease-release'),
    ]);
    const r = await provider.hibernate(handle, 'memory');
    expect(r.performed).toBe('filesystem');
    expect(replay.left()).toBe(0);
  });

  it('hibernate memory falls back to a stop when suspend fails', async () => {
    const { provider, logger } = over([
      fx('get-started'),
      fx('lease-201'),
      fx('exec-bootid-a'),
      fx('set-metadata'),
      { ...fx('suspend'), response: { status: 500, body: { error: 'suspend failed' } } },
      fx('stop'),
      fx('wait-stopped'),
      fx('lease-release'),
    ]);
    const r = await provider.hibernate(handle, 'memory');
    expect(r.performed).toBe('filesystem');
    expect(logger.lines.some((l) => l.level === 'warn' && /suspend failed/.test(l.msg))).toBe(true);
  });

  it('hibernate filesystem: stop, wait stopped with the instance id read before the stop', async () => {
    const { provider, replay } = over([
      fx('get-started'),
      fx('lease-201'),
      fx('stop'),
      fx('wait-stopped'),
      fx('lease-release'),
    ]);
    expect((await provider.hibernate(handle, 'filesystem')).performed).toBe('filesystem');
    expect(replay.left()).toBe(0);
  });

  it('restore from suspend: start, wait, and the same boot id means processes survived', async () => {
    const { provider, replay } = over([
      fx('get-suspended'),
      fx('lease-201'),
      fx('start', { headers: { 'fly-machine-lease-nonce': '5c35f65c9f95' } }),
      fx('wait-started'),
      fx('lease-release'),
      fx('exec-bootid-a'),
    ]);
    const r = await provider.restore(handle, specOf());
    expect(r.processesPreserved).toBe(true);
    expect(r.handle).toEqual(handle);
    expect(replay.left()).toBe(0);
  });

  it('restore from suspend with a new boot id is a cold boot: processesPreserved false', async () => {
    const { provider, logger } = over([
      fx('get-suspended'),
      fx('lease-201'),
      fx('start'),
      fx('wait-started'),
      fx('lease-release'),
      fx('exec-bootid-b'),
    ]);
    const r = await provider.restore(handle, specOf());
    expect(r.processesPreserved).toBe(false);
    expect(logger.lines.some((l) => /cold boot/.test(l.msg))).toBe(true);
  });

  it('a held lease (409) is a retryable busy and nothing is mutated', async () => {
    const { provider, replay } = over([fx('get-started'), fx('lease-409')]);
    const err = await provider.hibernate(handle, 'filesystem').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect(err).toMatchObject({ code: 'busy', retryable: true });
    expect(replay.left()).toBe(0);
  });

  it('destroy: force delete, wait destroyed, delete the volume', async () => {
    const { provider, replay } = over([
      fx('get-started'),
      fx('delete-machine'),
      fx('wait-destroyed'),
      fx('delete-volume'),
    ]);
    await provider.destroy(handle);
    expect(replay.left()).toBe(0);
  });

  it('list: follows fly-next-cursor and filters by tag again', async () => {
    const page2: Fixture = {
      request: {
        method: 'GET',
        path: fx('list-page-1').request.path,
        query: { limit: '1000', 'metadata.ethos.deployment': 'd1', cursor: 'c2' },
      },
      response: { status: 200, body: [] },
    };
    const { provider, replay } = over([fx('list-page-1'), page2]);
    const boxes = await provider.list({ 'ethos.deployment': 'd1' });
    expect(boxes).toEqual([
      {
        handle: { providerId: '148e2e2c1c2358', region: 'iad' },
        tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
        state: 'running',
        createdAt: Date.parse('2026-11-29T10:00:00Z'),
      },
    ]);
    expect(replay.left()).toBe(0);
  });

  it('status: 404 is gone', async () => {
    const gone: Fixture = {
      ...fx('get-started'),
      response: { status: 404, body: { error: 'not found' } },
    };
    const { provider } = over([gone]);
    expect(await provider.status(handle)).toBe('gone');
  });
});
