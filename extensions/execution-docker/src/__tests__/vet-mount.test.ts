import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForbiddenMountError, vetBindMountSource } from '../index';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'vet-mount-')));
const home = join(root, 'ethos-home');
mkdirSync(home);
mkdirSync(join(root, 'ws'));

describe('vetBindMountSource', () => {
  it('accepts a plain workspace', () => {
    expect(() => vetBindMountSource(join(root, 'ws'), { ethosHome: home })).not.toThrow();
  });

  it('refuses the forbidden roots, lexically and through a symlink (F5)', () => {
    expect(() => vetBindMountSource('/proc/self', { ethosHome: home })).toThrow(
      ForbiddenMountError,
    );
    symlinkSync('/dev', join(root, 'to-proc'));
    expect(() => vetBindMountSource(join(root, 'to-proc'), { ethosHome: home })).toThrow(
      ForbiddenMountError,
    );
  });

  it('refuses the ethos home, a symlink to it, a path inside it and a parent that holds it', () => {
    symlinkSync(home, join(root, 'to-home'));
    mkdirSync(join(home, 'sub'));
    for (const p of [home, join(root, 'to-home'), join(home, 'sub'), root]) {
      expect(() => vetBindMountSource(p, { ethosHome: home })).toThrow(ForbiddenMountError);
    }
  });

  it('denyEthosHome:false skips only the home check (staging dirs may live under it)', () => {
    expect(() =>
      vetBindMountSource(join(home, 'sub'), { ethosHome: home, denyEthosHome: false }),
    ).not.toThrow();
    expect(() => vetBindMountSource('/proc', { ethosHome: home, denyEthosHome: false })).toThrow(
      ForbiddenMountError,
    );
  });

  it('refuses a source that is or contains the docker socket directory (M1)', () => {
    // `/private/var` is macOS's real name for `/var`; on Linux it is an ordinary (absent) path that
    // holds no socket, so it is judged only where it is an alias.
    const macAliases = process.platform === 'darwin' ? ['/private/var/run', '/private/var'] : [];
    for (const p of ['/var/run', '/run', '/var', ...macAliases]) {
      expect(() => vetBindMountSource(p, { ethosHome: home })).toThrow(ForbiddenMountError);
      expect(() => vetBindMountSource(p, { ethosHome: home, denyEthosHome: false })).toThrow(
        ForbiddenMountError,
      );
    }
    symlinkSync('/var/run', join(root, 'to-var-run'));
    expect(() => vetBindMountSource(join(root, 'to-var-run'), { ethosHome: home })).toThrow(
      ForbiddenMountError,
    );
  });

  it('still accepts a sibling of the socket directory', () => {
    expect(() => vetBindMountSource(join(root, 'ws'), { ethosHome: home })).not.toThrow();
  });

  describe('other docker sockets (Docker Desktop, rootless, DOCKER_HOST)', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('refuses ~/.docker/run and its ancestors, and accepts a sibling', () => {
      const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), 'vet-home-')));
      mkdirSync(join(fakeHome, '.docker', 'run'), { recursive: true });
      mkdirSync(join(fakeHome, 'proj'));
      vi.stubEnv('HOME', fakeHome);
      for (const p of [join(fakeHome, '.docker', 'run'), join(fakeHome, '.docker'), fakeHome]) {
        expect(() => vetBindMountSource(p, { ethosHome: home, denyEthosHome: false })).toThrow(
          ForbiddenMountError,
        );
      }
      expect(() =>
        vetBindMountSource(join(fakeHome, 'proj'), { ethosHome: home, denyEthosHome: false }),
      ).not.toThrow();
    });

    it("refuses the directory of DOCKER_HOST's unix socket, through a symlink too", () => {
      const sockRoot = realpathSync(mkdtempSync(join(tmpdir(), 'vet-sock-')));
      mkdirSync(join(sockRoot, 'rootless'));
      mkdirSync(join(sockRoot, 'other'));
      vi.stubEnv('DOCKER_HOST', `unix://${join(sockRoot, 'rootless', 'docker.sock')}`);
      symlinkSync(join(sockRoot, 'rootless'), join(sockRoot, 'link'));
      for (const p of [join(sockRoot, 'rootless'), join(sockRoot, 'link'), sockRoot]) {
        expect(() => vetBindMountSource(p, { ethosHome: home, denyEthosHome: false })).toThrow(
          ForbiddenMountError,
        );
      }
      expect(() =>
        vetBindMountSource(join(sockRoot, 'other'), { ethosHome: home, denyEthosHome: false }),
      ).not.toThrow();
    });

    it('a tcp or malformed DOCKER_HOST adds no forbidden path', () => {
      vi.stubEnv('DOCKER_HOST', 'tcp://127.0.0.1:2375');
      expect(() => vetBindMountSource(join(root, 'ws'), { ethosHome: home })).not.toThrow();
    });
  });
});
