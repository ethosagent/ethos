import { describe, expect, it } from 'vitest';
import {
  createDaytonaSandboxProvider,
  DAYTONA_API_KEY_REF,
  DAYTONA_REFRESH_EVERY_MS,
  PROVIDER_NAME,
} from '../index';
import { daytonaOver, KEY, memorySecrets, silentLogger, specOf } from './helpers';
import { createMockDaytona } from './mock-daytona';

const callsOf = (mock: ReturnType<typeof createMockDaytona>, method: string) =>
  mock.calls.filter((c) => c.method === method);

describe('execution-daytona', () => {
  it('exports its provider name', () => {
    expect(PROVIDER_NAME).toBe('daytona');
  });
});

describe('restore re-applies the egress policy (S2)', () => {
  it("sends the spec's network settings after the start, before the box is used", async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'filesystem');
    mock.calls.length = 0;
    const open = specOf({ egress: { mode: 'allowCidrs', cidrs: ['10.0.0.0/8'], honoured: true } });
    await provider.restore(h, open);
    expect(mock.calls.map((c) => c.method)).toEqual(['get', 'start', 'updateNetworkSettings']);
    expect(callsOf(mock, 'updateNetworkSettings')[0]?.args[1]).toEqual({
      networkAllowList: '10.0.0.0/8',
    });
  });

  it('a block plan re-applies block-all, also on a box that is already running', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    await provider.restore(h, specOf());
    expect(callsOf(mock, 'updateNetworkSettings')[0]?.args[1]).toEqual({ networkBlockAll: true });
  });

  it('a failed re-apply refuses the restore with a typed error and deletes nothing', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'filesystem');
    mock.faults.networkUpdateFails = true;
    await expect(provider.restore(h, specOf())).rejects.toMatchObject({
      name: 'SandboxProviderError',
      code: 'unavailable',
    });
    expect(callsOf(mock, 'delete')).toEqual([]);
    expect(await provider.status(h)).not.toBe('gone');
  });
});

describe('an unrepresentable plan is refused before any box exists (E1)', () => {
  it('an IPv6 allow entry throws unsupported on create and creates no box', async () => {
    const { provider, mock } = daytonaOver();
    const spec = specOf({
      egress: { mode: 'allowCidrs', cidrs: ['2001:db8::/32'], honoured: true },
    });
    await expect(provider.create(spec)).rejects.toMatchObject({
      name: 'SandboxProviderError',
      code: 'unsupported',
    });
    expect(callsOf(mock, 'create')).toEqual([]);
  });

  it('on restore it refuses before any command and sends no network update', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'filesystem');
    mock.calls.length = 0;
    const spec = specOf({
      egress: { mode: 'allowCidrs', cidrs: ['2001:db8::/32'], honoured: true },
    });
    await expect(provider.restore(h, spec)).rejects.toMatchObject({ code: 'unsupported' });
    expect(callsOf(mock, 'start')).toEqual([]);
    expect(callsOf(mock, 'updateNetworkSettings')).toEqual([]);
  });
});

describe('touch throttles refreshActivity (E1)', () => {
  it('at most once per DAYTONA_REFRESH_EVERY_MS per box', async () => {
    const mock = createMockDaytona();
    let t = 1_000_000;
    const provider = createDaytonaSandboxProvider(
      {
        config: {},
        secrets: memorySecrets({ [DAYTONA_API_KEY_REF]: KEY }),
        logger: silentLogger,
      },
      { client: mock.factory, now: () => t },
    );
    const h = await provider.create(specOf());
    const touch = provider.touch;
    if (!touch) throw new Error('daytona has touch');
    await touch(h, 600_000);
    await touch(h, 600_000);
    t += DAYTONA_REFRESH_EVERY_MS - 1;
    await touch(h, 600_000);
    expect(callsOf(mock, 'refreshActivity')).toHaveLength(1);
    t += 1;
    await touch(h, 600_000);
    expect(callsOf(mock, 'refreshActivity')).toHaveLength(2);
  });
});
