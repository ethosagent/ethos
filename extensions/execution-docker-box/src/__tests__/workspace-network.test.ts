// G-MSN-WSNET (ADR 0017): a docker box runs on the default bridge only when the owner opt-in resolves for it
// (`ownerOpenNetwork`), whatever plan the spec carries. Without it, the plan decides as before: block is
// `--network none`, and an open plan that is not the owner opt-in is refused.
import { describe, expect, it } from 'vitest';
import { providerWith, specOf } from './helpers';

const network = (args: string[] | undefined): string | undefined => {
  const a = args ?? [];
  return a[a.indexOf('--network') + 1];
};

describe('owner open network', () => {
  it('a box the owner opted in gets the bridge, even though its plan is a refused block', async () => {
    const asked: string[] = [];
    const { provider, calls } = providerWith(undefined, {
      ownerOpenNetwork: async (spec) => {
        asked.push(spec.workspaceKey);
        return true;
      },
    });
    await provider.create(
      specOf({ egress: { mode: 'block', honoured: false, reason: 'cannot deny the floor' } }),
    );
    expect(asked).toEqual(['ws1']);
    expect(network(calls[0]?.args)).toBe('bridge');
  });

  it('wins over an allowlist plan this provider could not enforce', async () => {
    const { provider, calls } = providerWith(undefined, { ownerOpenNetwork: () => true });
    await provider.create(
      specOf({ egress: { mode: 'allowHosts', hosts: ['a.com'], honoured: true } }),
    );
    expect(network(calls[0]?.args)).toBe('bridge');
  });

  it('a box the owner did not opt in keeps network none for a block plan', async () => {
    const { provider, calls } = providerWith(undefined, { ownerOpenNetwork: () => false });
    await provider.create(specOf());
    expect(network(calls[0]?.args)).toBe('none');
  });

  it('with no resolver at all the box is none (chat turns, other missions)', async () => {
    const { provider, calls } = providerWith();
    await provider.create(specOf());
    expect(network(calls[0]?.args)).toBe('none');
  });

  it('a plain open plan is refused: only the owner opt-in plan maps to the bridge', async () => {
    const { provider, calls } = providerWith();
    await expect(
      provider.create(specOf({ egress: { mode: 'open', honoured: true } })),
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(calls).toEqual([]);
  });

  it('refuses the create, running nothing, when the resolver throws', async () => {
    const { provider, calls } = providerWith(undefined, {
      ownerOpenNetwork: () => {
        throw new Error('charter unreadable');
      },
    });
    await expect(provider.create(specOf())).rejects.toThrow(/charter unreadable/);
    expect(calls).toEqual([]);
  });
});
