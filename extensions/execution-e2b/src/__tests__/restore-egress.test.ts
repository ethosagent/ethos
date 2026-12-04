// E2B restore re-applies egress (plan closeout T8, finding F2): `connect` resumes the box with
// whatever network config it was paused with, so the restore spec's egress is sent with
// `updateNetwork` right after, and the credential proxy then rebinds on top of it.
import { withCredentialProxy } from '@ethosagent/execution-sandbox';
import type { CredentialProxyRule, EgressPlan } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { networkUpdateFor } from '../map';
import { e2bOver, specOf } from './helpers';
import { MockE2BError } from './mock-e2b';

const names = (calls: { method: string }[]) =>
  calls.map((c) => c.method).filter((m) => m === 'connect' || m === 'updateNetwork' || m === 'run');
const updates = (calls: { method: string; args: unknown[] }[]) =>
  calls.filter((c) => c.method === 'updateNetwork');

const BLOCK: EgressPlan = { mode: 'block', honoured: true };
const GITHUB: EgressPlan = { mode: 'allowHosts', hosts: ['github.com'], honoured: true };
const RULE: CredentialProxyRule = {
  name: 'GITHUB_TOKEN',
  hosts: ['github.com'],
  header: 'Authorization',
  value: 'Bearer ghp_restore_secret_value',
};

describe('E2B restore re-applies egress', () => {
  it('create with block, hibernate, restore with allowHosts: connect then updateNetwork(new plan)', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf({ egress: BLOCK }));
    await provider.hibernate(h, 'memory');
    mock.calls.length = 0;
    await provider.restore(h, specOf({ egress: GITHUB }));
    expect(names(mock.calls)).toEqual(['connect', 'updateNetwork']);
    expect(updates(mock.calls)[0]?.args).toEqual([h.providerId, networkUpdateFor(GITHUB, [])]);
    expect(networkUpdateFor(GITHUB, [])).toEqual({
      allowOut: ['github.com'],
      denyOut: ['0.0.0.0/0'],
    });
  });

  it('a block plan is re-sent as deny-all, never left to what the box was paused with', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf({ egress: GITHUB }));
    await provider.hibernate(h, 'filesystem');
    mock.calls.length = 0;
    await provider.restore(h, specOf({ egress: BLOCK }));
    expect(updates(mock.calls)[0]?.args[1]).toEqual({ denyOut: ['0.0.0.0/0'] });
  });

  it('through withCredentialProxy: connect, updateNetwork (plan), then the bind with rules last', async () => {
    const { provider: raw, mock } = e2bOver();
    const provider = withCredentialProxy(raw, { rules: async () => [RULE] });
    const spec = specOf({ egress: GITHUB });
    const h = await provider.create(spec);
    await provider.hibernate(h, 'memory');
    mock.calls.length = 0;
    await provider.restore(h, spec);
    expect(names(mock.calls)).toEqual(['connect', 'updateNetwork', 'updateNetwork']);
    const sent = updates(mock.calls).map((c) => c.args[1]);
    expect(sent[0]).toEqual(networkUpdateFor(GITHUB, []));
    expect(sent[1]).toEqual(networkUpdateFor(GITHUB, [RULE]));
    expect(sent[1]).toHaveProperty('rules');
  });

  it('a failing updateNetwork rejects the restore and no exec runs', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf({ egress: BLOCK }));
    await provider.hibernate(h, 'memory');
    mock.client.updateNetwork = async () => {
      throw new MockE2BError('ServiceBusyError', 'network api busy', 503);
    };
    mock.calls.length = 0;
    await expect(provider.restore(h, specOf({ egress: GITHUB }))).rejects.toMatchObject({
      code: 'busy',
    });
    expect(names(mock.calls)).not.toContain('run');
  });

  it('a restore spec the adapter refuses (allowlist plus extra deny) rejects before any connect, no exec', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf({ egress: BLOCK }));
    await provider.hibernate(h, 'memory');
    const bad: EgressPlan = {
      mode: 'allowCidrs',
      cidrs: ['10.0.0.0/8'],
      deny: ['10.1.0.0/16'],
      honoured: true,
    };
    mock.calls.length = 0;
    await expect(provider.restore(h, specOf({ egress: bad }))).rejects.toMatchObject({
      code: 'unsupported',
    });
    expect(names(mock.calls)).toEqual([]);
  });
});
