// G-MSN-WSFOLDER (review 6 M2): `docker start` re-binds whatever the box was created with, so a restore
// re-vets the folder first (the `workspaceMount` dependency, without claiming) and refuses when the box's
// bind source differs from the vetted one, when the vet refuses, or when the box has a folder the mission no
// longer names. Driven by a fake docker CLI: no daemon.
import type { SandboxHandle } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { DockerBoxDeps } from '../index';
import { fail, NAME, ok, providerWith, specOf } from './helpers';

const H: SandboxHandle = { providerId: NAME };
const SOURCE = '/Users/me/ethos-work/m1';

const bindJson = (source: string, destination = '/workspace/repo') =>
  JSON.stringify([{ Type: 'bind', Source: source, Destination: destination, RW: true }]);

/** A fake whose `docker inspect --format {{json .Mounts}}` answers `mounts`. */
const withMounts = (mounts: string) => (a: string[]) =>
  a[0] === 'inspect' && a.includes('{{json .Mounts}}') ? ok(`${mounts}\n`) : undefined;

const started = (calls: Array<{ args: string[] }>) => calls.some((c) => c.args[0] === 'start');

describe('restore re-vets the mounted folder', () => {
  it('starts the box when the bind source is the folder the vet answers now, and asks without claiming', async () => {
    const asked: Array<{ key: string; claim: boolean | undefined }> = [];
    const workspaceMount: DockerBoxDeps['workspaceMount'] = async (spec, o) => {
      asked.push({ key: spec.workspaceKey, claim: o?.claim });
      return { hostPath: SOURCE };
    };
    const { provider, calls } = providerWith(withMounts(bindJson(SOURCE)), { workspaceMount });
    await expect(provider.restore(H, specOf())).resolves.toEqual({
      handle: H,
      processesPreserved: false,
    });
    expect(asked).toEqual([{ key: 'ws1', claim: false }]);
    expect(started(calls)).toBe(true);
  });

  it('refuses, without starting, when the box is bound to a different source', async () => {
    const { provider, calls } = providerWith(withMounts(bindJson('/Users/me/.config/git')), {
      workspaceMount: async () => ({ hostPath: SOURCE }),
    });
    await expect(provider.restore(H, specOf())).rejects.toThrow(/does not match/);
    expect(started(calls)).toBe(false);
  });

  it('refuses, without starting, when the vet now refuses the folder', async () => {
    const { provider, calls } = providerWith(withMounts(bindJson(SOURCE)), {
      workspaceMount: async () => {
        throw new Error('workspace_folder_symlink: /x is a symlink');
      },
    });
    await expect(provider.restore(H, specOf())).rejects.toThrow(/workspace_folder_symlink/);
    expect(started(calls)).toBe(false);
  });

  it('refuses a box that has a folder bound when the mission no longer names one', async () => {
    const { provider, calls } = providerWith(withMounts(bindJson(SOURCE)), {
      workspaceMount: async () => undefined,
    });
    await expect(provider.restore(H, specOf())).rejects.toThrow(/does not match/);
    expect(started(calls)).toBe(false);
  });

  it('refuses a box with no folder bound when the vet answers one', async () => {
    const { provider, calls } = providerWith(withMounts('[]'), {
      workspaceMount: async () => ({ hostPath: SOURCE }),
    });
    await expect(provider.restore(H, specOf())).rejects.toThrow(/does not match/);
    expect(started(calls)).toBe(false);
  });

  it('refuses when the mounts cannot be read', async () => {
    const { provider, calls } = providerWith(
      (a) =>
        a[0] === 'inspect' && a.includes('{{json .Mounts}}') ? fail('daemon went away') : undefined,
      { workspaceMount: async () => ({ hostPath: SOURCE }) },
    );
    await expect(provider.restore(H, specOf())).rejects.toThrow();
    expect(started(calls)).toBe(false);
  });

  it('starts a box with no folder on both sides, as before', async () => {
    const { provider, calls } = providerWith(withMounts('[]'), {
      workspaceMount: async () => undefined,
    });
    await provider.restore(H, specOf());
    expect(started(calls)).toBe(true);
  });
});
