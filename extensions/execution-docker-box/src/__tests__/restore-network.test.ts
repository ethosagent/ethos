// G-MSN-WSNET (ADR 0017, review M2): `docker start` keeps the network a box was created with, so a restore asks
// `ownerOpenNetwork` again and refuses a bridged box when the answer is now false (the normal path then
// recreates it closed). A box already on `none` restarts whatever the answer. Fake docker CLI: no daemon.
import type { SandboxHandle } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { DockerBoxDeps } from '../index';
import { fail, NAME, ok, providerWith, specOf } from './helpers';

const H: SandboxHandle = { providerId: NAME };

/** A fake whose `docker inspect --format {{.HostConfig.NetworkMode}}` answers `mode`. */
const withMode = (mode: string) => (a: string[]) =>
  a[0] === 'inspect' && a.includes('{{.HostConfig.NetworkMode}}') ? ok(`${mode}\n`) : undefined;

const started = (calls: Array<{ args: string[] }>) => calls.some((c) => c.args[0] === 'start');

describe('restore re-checks the network', () => {
  it('refuses, without starting, a bridged box when the decision is now closed', async () => {
    const asked: string[] = [];
    const ownerOpenNetwork: DockerBoxDeps['ownerOpenNetwork'] = async (spec) => {
      asked.push(spec.workspaceKey);
      return false;
    };
    const { provider, calls } = providerWith(withMode('bridge'), { ownerOpenNetwork });
    await expect(provider.restore(H, specOf())).rejects.toThrow(/restore refused.*network/);
    expect(asked).toEqual(['ws1']);
    expect(started(calls)).toBe(false);
  });

  it('refuses a box on the default network too (docker names it "default")', async () => {
    const { provider, calls } = providerWith(withMode('default'), {
      ownerOpenNetwork: () => false,
    });
    await expect(provider.restore(H, specOf())).rejects.toThrow(/restore refused/);
    expect(started(calls)).toBe(false);
  });

  it('starts a bridged box while the decision is still open', async () => {
    const { provider, calls } = providerWith(withMode('bridge'), { ownerOpenNetwork: () => true });
    await provider.restore(H, specOf());
    expect(started(calls)).toBe(true);
  });

  it('starts a closed box whatever the decision says', async () => {
    for (const answer of [true, false]) {
      const { provider, calls } = providerWith(withMode('none'), {
        ownerOpenNetwork: () => answer,
      });
      await provider.restore(H, specOf());
      expect(started(calls)).toBe(true);
    }
  });

  it('refuses when the decision throws, and when the network cannot be read', async () => {
    const thrower = providerWith(withMode('bridge'), {
      ownerOpenNetwork: () => {
        throw new Error('charter unreadable');
      },
    });
    await expect(thrower.provider.restore(H, specOf())).rejects.toThrow(/charter unreadable/);
    expect(started(thrower.calls)).toBe(false);
    const blind = providerWith(
      (a) =>
        a[0] === 'inspect' && a.includes('{{.HostConfig.NetworkMode}}')
          ? fail('daemon went away')
          : undefined,
      { ownerOpenNetwork: () => false },
    );
    await expect(blind.provider.restore(H, specOf())).rejects.toThrow();
    expect(started(blind.calls)).toBe(false);
  });

  it('does not inspect the network at all without a resolver', async () => {
    const { provider, calls } = providerWith(withMode('bridge'));
    await provider.restore(H, specOf());
    expect(calls.some((c) => c.args.includes('{{.HostConfig.NetworkMode}}'))).toBe(false);
    expect(started(calls)).toBe(true);
  });
});
