// E2B credential proxy (plan 08 Task 4.2): `bindCredentialProxy` sends one `updateNetwork` whose
// payload is the plan's egress rebuilt plus per-host header rules; a failure names hosts only and
// nothing logs or returns the value.
import {
  type CredentialProxyRule,
  type EgressPlan,
  type Logger,
  SandboxProviderError,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createE2BSandboxProvider, E2B_API_KEY_REF } from '../index';
import { networkUpdateFor } from '../map';
import { KEY, memorySecrets, specOf } from './helpers';
import { createMockE2B, MockE2BError } from './mock-e2b';

const SECRET = 'ghp_e2b_proxy_secret_value';
const GH: CredentialProxyRule = {
  name: 'GITHUB_TOKEN',
  hosts: ['api.github.com'],
  header: 'Authorization',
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

function rig() {
  const mock = createMockE2B();
  const logged: string[] = [];
  const log = (m: string, meta?: unknown) => void logged.push(`${m} ${JSON.stringify(meta ?? {})}`);
  const logger: Logger = { debug: log, info: log, warn: log, error: log, child: () => logger };
  const provider = createE2BSandboxProvider(
    { config: {}, secrets: memorySecrets({ [E2B_API_KEY_REF]: KEY }), logger },
    { client: mock.factory },
  );
  return { mock, provider, logged };
}

const updates = (mock: ReturnType<typeof createMockE2B>) =>
  mock.calls.filter((c) => c.method === 'updateNetwork');

describe('e2b bindCredentialProxy', () => {
  it('declares credentialProxy and implements the port method', () => {
    const { provider } = rig();
    expect(provider.capabilities.credentialProxy).toBe(true);
    expect(typeof provider.bindCredentialProxy).toBe('function');
  });

  it('sends updateNetwork with the allowlist rebuilt and one header set per host', async () => {
    const { mock, provider } = rig();
    const h = await provider.create(specOf({ egress: ALLOW }));
    await provider.bindCredentialProxy?.(h, ALLOW, [GH, NPM]);
    expect(updates(mock).map((c) => c.args)).toEqual([
      [
        h.providerId,
        {
          allowOut: ['api.github.com', 'registry.npmjs.org', 'example.org'],
          denyOut: ['0.0.0.0/0'],
          rules: {
            'api.github.com': [
              {
                transform: {
                  headers: { Authorization: `Bearer ${SECRET}`, 'x-npm-token': NPM.value },
                },
              },
            ],
            'registry.npmjs.org': [{ transform: { headers: { 'x-npm-token': NPM.value } } }],
          },
        },
      ],
    ]);
  });

  it('the proxied header reaches api.github.com only, never the box env', async () => {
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

  it('an open plan lists the rule hosts in allowOut and keeps the deny list', () => {
    const open: EgressPlan = { mode: 'open', deny: ['169.254.169.254/32'], honoured: true };
    expect(networkUpdateFor(open, [GH])).toEqual({
      allowOut: ['api.github.com'],
      denyOut: ['169.254.169.254/32'],
      rules: { 'api.github.com': [{ transform: { headers: { Authorization: GH.value } } }] },
    });
  });

  it('[] clears every header rule (the update replaces the whole config)', () => {
    expect(networkUpdateFor(ALLOW, [])).toEqual({
      allowOut: ['api.github.com', 'registry.npmjs.org', 'example.org'],
      denyOut: ['0.0.0.0/0'],
    });
  });

  it('refuses rules on a blocked box, naming the host only', () => {
    const block: EgressPlan = { mode: 'block', honoured: true };
    expect(() => networkUpdateFor(block, [GH])).toThrow(/api\.github\.com/);
    expect(() => networkUpdateFor(block, [GH])).not.toThrow(new RegExp(SECRET));
    expect(networkUpdateFor(block, [])).toEqual({ denyOut: ['0.0.0.0/0'] });
  });

  it('an SDK failure names the hosts, never the value, and nothing is logged', async () => {
    const { mock, provider, logged } = rig();
    const h = await provider.create(specOf({ egress: ALLOW }));
    mock.client.updateNetwork = async () => {
      throw new MockE2BError('InvalidArgumentError', `bad header value Bearer ${SECRET}`, 400);
    };
    const err = await provider.bindCredentialProxy?.(h, ALLOW, [GH]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect(String((err as Error).message)).toContain('api.github.com');
    expect(String((err as Error).message)).not.toContain(SECRET);
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('status never surfaces network info (getInfo readback carries header values)', async () => {
    const { mock, provider } = rig();
    const h = await provider.create(specOf({ egress: ALLOW }));
    const getInfo = mock.client.getInfo.bind(mock.client);
    mock.client.getInfo = async (id) => ({
      ...((await getInfo(id)) as object),
      network: { rules: { 'api.github.com': [{ transform: { headers: { a: SECRET } } }] } },
    });
    expect(JSON.stringify(await provider.status(h))).not.toContain(SECRET);
    expect(JSON.stringify(await provider.list({}))).not.toContain(SECRET);
  });
});
