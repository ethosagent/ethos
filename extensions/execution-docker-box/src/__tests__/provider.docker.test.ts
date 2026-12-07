// The real thing: the contract kit and a hardening check against a running Docker daemon.
// Skips (never fails) when no daemon answers or the image is not already local; it never pulls.
// Image: ETHOS_TEST_DOCKER_IMAGE, default `alpine:3` (busybox sh, tr, grep, cat).
//   ETHOS_TEST_DOCKER_IMAGE=node:24-bookworm pnpm vitest run extensions/execution-docker-box/src/__tests__/provider.docker.test.ts
import { spawnSync } from 'node:child_process';
import { runSandboxProviderConformance } from '@ethosagent/execution-sandbox/conformance';
import { afterAll, describe, expect, it } from 'vitest';
import { createDockerBoxProvider } from '../index';
import { drain, noSecrets, silentLogger, specOf } from './helpers';

const image = process.env.ETHOS_TEST_DOCKER_IMAGE ?? 'alpine:3';
const docker = (...args: string[]) =>
  spawnSync('docker', args, { encoding: 'utf8', timeout: 15_000 });
const ready =
  docker('info', '--format', '{{.ServerVersion}}').status === 0 &&
  docker('image', 'inspect', image).status === 0;

const makeProvider = () =>
  createDockerBoxProvider({ config: {}, secrets: noSecrets, logger: silentLogger });

describe.skipIf(!ready)(`docker box provider against a live daemon (${image})`, () => {
  const created: string[] = [];
  afterAll(async () => {
    const p = makeProvider();
    for (const providerId of created) await p.destroy({ providerId });
  });

  it('creates a hardened, labelled box that execs, hibernates, restores and is destroyed', async () => {
    const p = makeProvider();
    const h = await p.create(specOf({ template: image }));
    created.push(h.providerId);
    const inspect = JSON.parse(docker('inspect', h.providerId).stdout)[0];
    expect(inspect.HostConfig.Privileged).toBe(false);
    expect(inspect.HostConfig.CapDrop).toEqual(['ALL']);
    expect(inspect.HostConfig.CapAdd).toBeNull();
    expect(inspect.HostConfig.SecurityOpt).toContain('no-new-privileges');
    expect(inspect.HostConfig.NetworkMode).toBe('none');
    expect(inspect.HostConfig.PidsLimit).toBe(512);
    expect(inspect.HostConfig.Memory).toBe(2048 * 1024 * 1024);
    expect(inspect.Mounts).toEqual([]);
    expect(inspect.Config.Labels['ethos.sandbox']).toBe('managed');

    const out = await drain(
      p.exec(h, 'echo "$X $(pwd)"; echo err >&2; exit 7', { env: { X: 'v' } }),
    );
    expect(out).toContainEqual({ stream: 'stdout', data: 'v /workspace\n' });
    expect(out.at(-1)).toEqual({ stream: 'exit', code: 7 });

    await p.writeFile(h, '/workspace/sub/f.bin', new Uint8Array([0, 1, 255]));
    expect([...(await p.readFile(h, '/workspace/sub/f.bin'))]).toEqual([0, 1, 255]);

    expect((await p.hibernate(h, 'memory')).performed).toBe('filesystem');
    expect(await p.status(h)).toBe('hibernated');
    await p.restore(h, specOf({ template: image }));
    expect(await p.status(h)).toBe('running');
    expect([...(await p.readFile(h, '/workspace/sub/f.bin'))]).toEqual([0, 1, 255]);

    expect((await p.list({ 'ethos.row': 'row1' })).map((r) => r.handle.providerId)).toContain(
      h.providerId,
    );
    await p.destroy(h);
    await p.destroy(h);
    expect(await p.status(h)).toBe('gone');
  }, 120_000);

  it('kills the running command when the timeout fires', async () => {
    const p = makeProvider();
    const h = await p.create(specOf({ template: image }));
    created.push(h.providerId);
    await expect(drain(p.exec(h, 'sleep 300', { env: {}, timeoutMs: 1500 }))).rejects.toThrow(
      /timed out/,
    );
    const ps = await drain(p.exec(h, 'ps', { env: {} }));
    expect(ps.map((c) => (c.stream === 'exit' ? '' : c.data)).join('')).not.toContain('sleep 300');
    await p.destroy(h);
  }, 120_000);

  it('refuses to destroy a container that is not an Ethos box', async () => {
    const name = `ethos-box-${'d'.repeat(32)}`;
    expect(
      docker('run', '-d', '--name', name, '--network', 'none', '--entrypoint', 'sleep', image, '60')
        .status,
    ).toBe(0);
    try {
      await expect(makeProvider().destroy({ providerId: name })).rejects.toThrow(
        /not an Ethos box/,
      );
      expect(docker('inspect', name).status).toBe(0);
    } finally {
      docker('rm', '-f', name);
    }
  }, 60_000);

  runSandboxProviderConformance(
    makeProvider,
    { live: false, spec: { template: image } },
    'docker (live daemon)',
  );
});
