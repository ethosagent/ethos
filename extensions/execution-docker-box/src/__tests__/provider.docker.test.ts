// The real thing: the contract kit and a hardening check against a running Docker daemon.
// Skips (never fails) when no daemon answers or the image is not already local; it never pulls.
// Image: ETHOS_TEST_DOCKER_IMAGE, default `alpine:3` (busybox sh, tr, grep, cat).
//   ETHOS_TEST_DOCKER_IMAGE=node:24-bookworm pnpm vitest run extensions/execution-docker-box/src/__tests__/provider.docker.test.ts
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  // G-MSN-WSFOLDER, for real: the one mount is the owner's folder, live, and the git dir stays outside it.
  it('mounts the workspace folder read-write: a file written in the box is on the host, and no .git is', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ethos-ws-live-')));
    try {
      const p = createDockerBoxProvider(
        { config: {}, secrets: noSecrets, logger: silentLogger },
        { workspaceMount: async () => ({ hostPath: folder }) },
      );
      const h = await p.create(specOf({ template: image }));
      created.push(h.providerId);
      const inspect = JSON.parse(docker('inspect', h.providerId).stdout)[0];
      expect(inspect.Mounts).toHaveLength(1);
      expect(inspect.Mounts[0]).toMatchObject({
        Type: 'bind',
        Source: folder,
        Destination: '/workspace/repo',
        RW: true,
      });
      expect(inspect.HostConfig.Privileged).toBe(false);
      expect(inspect.HostConfig.CapDrop).toEqual(['ALL']);
      expect(inspect.Config.Env).toContain('GIT_DIR=/workspace/.mission-git');
      expect(inspect.Config.Env).toContain('GIT_WORK_TREE=/workspace/repo');

      const out = await drain(
        p.exec(h, 'echo from-box > /workspace/repo/note.txt; echo "$GIT_DIR"', { env: {} }),
      );
      expect(out.at(-1)).toEqual({ stream: 'exit', code: 0 });
      expect(readFileSync(join(folder, 'note.txt'), 'utf8')).toBe('from-box\n');

      const hasGit = await drain(p.exec(h, 'command -v git', { env: {} }));
      if (hasGit.at(-1)?.stream === 'exit' && (hasGit.at(-1) as { code: number }).code === 0) {
        const g = await drain(
          p.exec(
            h,
            'cd /workspace/repo && git init -q -b main && git add note.txt && ' +
              'git -c user.name=t -c user.email=t@x commit -q -m one && git rev-parse --git-dir',
            { env: {} },
          ),
        );
        expect(g.map((c) => (c.stream === 'stdout' ? c.data : '')).join('')).toContain(
          '/workspace/.mission-git',
        );
        expect(existsSync(join(folder, '.git'))).toBe(false);
        expect(readdirSync(folder)).toEqual(['note.txt']);
      }
      await p.destroy(h);
      expect(readFileSync(join(folder, 'note.txt'), 'utf8')).toBe('from-box\n');
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 120_000);

  // Review 6 M2, for real: the bind source docker reports is the string the vet answers, so a restore of
  // an unchanged box starts, and one whose vetted folder moved is refused without a `docker start`.
  it('restore re-vets: starts when the bind source matches, refuses when the vetted folder changed', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ethos-ws-live-')));
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'ethos-ws-live-')));
    try {
      let answer = folder;
      const p = createDockerBoxProvider(
        { config: {}, secrets: noSecrets, logger: silentLogger },
        { workspaceMount: async () => ({ hostPath: answer }) },
      );
      const h = await p.create(specOf({ template: image }));
      created.push(h.providerId);
      await p.hibernate(h, 'filesystem');
      expect(await p.status(h)).toBe('hibernated');
      answer = other;
      await expect(p.restore(h, specOf({ template: image }))).rejects.toThrow(/does not match/);
      expect(await p.status(h)).toBe('hibernated');
      answer = folder;
      await p.restore(h, specOf({ template: image }));
      expect(await p.status(h)).toBe('running');
      await p.destroy(h);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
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
