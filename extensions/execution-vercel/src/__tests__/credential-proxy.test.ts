// Vercel credential proxy (plan 08 Task 4.2): `bindCredentialProxy` sends one
// `update({ networkPolicy })` in the record form of `allow`, each rule host carrying a header
// transform and every other allowed domain `[]`; a failure names hosts only and nothing logs the
// value.
import { type CredentialProxyRule, type EgressPlan, SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createVercelSandboxProvider, VERCEL_TOKEN_REF } from '../index';
import { proxyNetworkPolicyFor } from '../map';
import { DEFAULT_CONFIG, memorySecrets, recordingLogger, specOf, TOKEN } from './helpers';
import { createMockVercel, MockApiError } from './mock-vercel';

const SECRET = 'ghp_vercel_proxy_secret_value';
const GH: CredentialProxyRule = {
  name: 'GITHUB_TOKEN',
  hosts: ['api.github.com'],
  header: 'authorization',
  value: `Bearer ${SECRET}`,
};
const NPM: CredentialProxyRule = {
  name: 'NPM_TOKEN',
  hosts: ['registry.npmjs.org', 'api.github.com'],
  header: 'x-npm-token',
  value: 'npm_secret_value_123',
};
const ALLOW: EgressPlan = {
  mode: 'allowHosts',
  hosts: ['api.github.com', 'registry.npmjs.org', 'example.org'],
  honoured: true,
};
const FLOOR = expect.arrayContaining(['169.254.0.0/16']);

function rig() {
  const mock = createMockVercel();
  const logger = recordingLogger();
  const provider = createVercelSandboxProvider(
    { config: DEFAULT_CONFIG, secrets: memorySecrets({ [VERCEL_TOKEN_REF]: TOKEN }), logger },
    { client: mock.factory },
  );
  return { mock, provider, logger };
}

describe('vercel bindCredentialProxy', () => {
  it('declares credentialProxy and implements the port method', () => {
    const { provider } = rig();
    expect(provider.capabilities.credentialProxy).toBe(true);
    expect(typeof provider.bindCredentialProxy).toBe('function');
  });

  it('sends update({ networkPolicy }) in the record form, subnets deny kept', async () => {
    const { mock, provider } = rig();
    const h = await provider.create(specOf({ egress: ALLOW }));
    await provider.bindCredentialProxy?.(h, ALLOW, [GH, NPM]);
    const sent = mock.calls.filter((c) => c.method === 'setNetworkPolicy').at(-1)?.args;
    expect(sent).toEqual([
      h.providerId,
      {
        allow: {
          'api.github.com': [
            { transform: [{ headers: { authorization: GH.value, 'x-npm-token': NPM.value } }] },
          ],
          'registry.npmjs.org': [{ transform: [{ headers: { 'x-npm-token': NPM.value } }] }],
          'example.org': [],
        },
        subnets: { deny: FLOOR },
      },
    ]);
  });

  it('the header reaches api.github.com only, never the box env', async () => {
    const { provider } = rig();
    const h = await provider.create(specOf({ egress: ALLOW }));
    await provider.bindCredentialProxy?.(h, ALLOW, [GH]);
    const run = async (cmd: string) => {
      let out = '';
      for await (const c of provider.exec(h, cmd, { env: {} })) {
        if (c.stream === 'stdout') out += c.data;
      }
      return out;
    };
    expect(await run('env')).not.toContain(SECRET);
    expect(await run('curl -sS https://api.github.com/user')).toContain(SECRET);
    expect(await run('curl -sS https://example.org/')).not.toContain(SECRET);
  });

  it('an open plan keeps the catch-all and adds the rule host', () => {
    const open: EgressPlan = { mode: 'open', honoured: true };
    expect(proxyNetworkPolicyFor(open, [GH])).toEqual({
      allow: {
        '*': [],
        'api.github.com': [{ transform: [{ headers: { authorization: GH.value } }] }],
      },
      subnets: { deny: FLOOR },
    });
  });

  it('[] clears the rules: every allowed domain is []', () => {
    expect(proxyNetworkPolicyFor(ALLOW, [])).toEqual({
      allow: { 'api.github.com': [], 'registry.npmjs.org': [], 'example.org': [] },
      subnets: { deny: FLOOR },
    });
  });

  it('refuses rules on a deny-all plan, naming the host only', () => {
    const block: EgressPlan = { mode: 'block', honoured: true };
    let err: unknown;
    try {
      proxyNetworkPolicyFor(block, [GH]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect((err as SandboxProviderError).code).toBe('unsupported');
    expect(String((err as Error).message)).toContain('api.github.com');
    expect(String((err as Error).message)).not.toContain(SECRET);
    expect(proxyNetworkPolicyFor(block, [])).toBe('deny-all');
  });

  it('an SDK failure names the hosts, never the value, and nothing is logged', async () => {
    const { mock, provider, logger } = rig();
    const h = await provider.create(specOf({ egress: ALLOW }));
    mock.client.setNetworkPolicy = async () => {
      throw new MockApiError(400, 'bad_request', `invalid header Bearer ${SECRET}`);
    };
    const err = await provider.bindCredentialProxy?.(h, ALLOW, [GH]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect(String((err as Error).message)).toContain('api.github.com');
    expect(String((err as Error).message)).not.toContain(SECRET);
    expect(JSON.stringify(logger.lines)).not.toContain(SECRET);
  });
});
