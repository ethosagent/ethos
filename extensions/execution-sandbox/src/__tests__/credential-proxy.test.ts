// The credential-proxy decorator (plan 08 Task 4.2): bind after create and restore through the
// manager, fail closed, never widen egress, never name a value.
import type { CredentialProxyRule, EgressPlan, SandboxProvider } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  credentialProxyRuleError,
  credentialProxySupported,
  proxyHostsAllowed,
  withCredentialProxy,
} from '../credential-proxy';
import { providerView } from '../effective-provider';
import { collectExec, createFakeSandboxProvider, type FakeUpstreamRequest } from '../testing';
import { BASE_SPEC, setup } from './manager-helpers';

const TOKEN = 'ghp_proxy_secret_value_123';
const GITHUB: EgressPlan = {
  mode: 'allowHosts',
  hosts: ['api.github.com', 'example.org'],
  honoured: true,
};
const RULE: CredentialProxyRule = {
  name: 'GITHUB_TOKEN',
  hosts: ['api.github.com'],
  header: 'Authorization',
  value: `Bearer ${TOKEN}`,
};

function proxied(rules: CredentialProxyRule[] = [RULE], over: Parameters<typeof setup>[0] = {}) {
  const seen: FakeUpstreamRequest[] = [];
  const s = setup(
    { mode: 'filesystem', credentialProxy: true, upstream: (r) => seen.push(r), ...over },
    {},
  );
  const provider = withCredentialProxy(s.fake, { rules: async () => rules });
  const m = setup({}, { provider, spec: { ...BASE_SPEC, egress: GITHUB } });
  return { ...m, fake: s.fake, seen };
}

const run = async (m: ReturnType<typeof proxied>['manager'], cmd: string) => {
  const { chunks } = await m.exec('goal:g1', cmd, { env: {} });
  return collectExec(chunks);
};

describe('withCredentialProxy', () => {
  it('binds after create: the header reaches api.github.com, never the box env', async () => {
    const { manager, fake, seen } = proxied();
    expect((await run(manager, 'printenv GITHUB_TOKEN')).stdout).toBe('');
    await run(manager, 'curl -sS https://api.github.com/user');
    await run(manager, 'curl -sS https://example.org/');
    expect(seen.map((r) => [r.host, r.headers.authorization])).toEqual([
      ['api.github.com', `Bearer ${TOKEN}`],
      ['example.org', undefined],
    ]);
    const methods = fake.calls.map((c) => c.method);
    expect(methods.indexOf('bindCredentialProxy')).toBe(methods.indexOf('create') + 1);
    expect(JSON.stringify(fake.calls)).not.toContain(TOKEN);
  });

  it('binds again after hibernate and restore', async () => {
    const { manager, seen } = proxied();
    await run(manager, 'echo one');
    await manager.hibernate('goal:g1', 'idle');
    await run(manager, 'curl -sS https://api.github.com/user');
    expect(seen.at(-1)?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('a failed bind after create destroys the new box and throws, naming the binding only', async () => {
    const fake = createFakeSandboxProvider({ mode: 'filesystem', credentialProxy: true });
    const broken: SandboxProvider = {
      ...fake,
      capabilities: fake.capabilities,
      bindCredentialProxy: async () => {
        throw new Error(`vendor said no to ${TOKEN}`);
      },
    };
    const { manager } = setup(
      {},
      {
        provider: withCredentialProxy(broken, { rules: async () => [RULE] }),
        spec: { ...BASE_SPEC, egress: GITHUB },
      },
    );
    const err = await run(manager, 'echo hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect(String((err as Error).message)).toContain('GITHUB_TOKEN → api.github.com');
    expect(String((err as Error).message)).not.toContain(TOKEN);
    expect(fake.control.boxIds()).toEqual([]);
    expect(fake.calls.filter((c) => c.method === 'exec')).toEqual([]);
  });

  it('a failed bind after restore throws: no exec runs unbound', async () => {
    let fail = false;
    const fake = createFakeSandboxProvider({ mode: 'filesystem', credentialProxy: true });
    const bind = fake.bindCredentialProxy?.bind(fake);
    const flaky: SandboxProvider = {
      ...fake,
      capabilities: fake.capabilities,
      bindCredentialProxy: async (h, e, r) => {
        if (fail) throw new Error('bind failed');
        await bind?.(h, e, r);
      },
    };
    const { manager, ledger } = setup(
      {},
      {
        provider: withCredentialProxy(flaky, { rules: async () => [RULE] }),
        spec: { ...BASE_SPEC, egress: GITHUB },
      },
    );
    await run(manager, 'echo one');
    await manager.hibernate('goal:g1', 'idle');
    fail = true;
    const execsBefore = fake.calls.filter((c) => c.method === 'exec').length;
    await expect(run(manager, 'echo two')).rejects.toBeInstanceOf(SandboxProviderError);
    expect(fake.calls.filter((c) => c.method === 'exec').length).toBe(execsBefore);
    expect(ledger.getByKey('goal:g1')?.state).toBe('hibernated');
  });

  it('refuses a host outside the egress plan before create runs', async () => {
    const { manager, fake } = proxied([{ ...RULE, hosts: ['evil.example'] }]);
    const err = await run(manager, 'echo hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect((err as SandboxProviderError).code).toBe('unsupported');
    expect(String((err as Error).message)).toContain('host evil.example is not allowed');
    expect(fake.calls.some((c) => c.method === 'create')).toBe(false);
  });

  it('refuses a value containing CR or LF before create runs', async () => {
    const { manager, fake } = proxied([{ ...RULE, value: 'Bearer x\r\nHost: evil' }]);
    await expect(run(manager, 'echo hi')).rejects.toThrow(/line break/);
    expect(fake.calls.some((c) => c.method === 'create')).toBe(false);
    expect(credentialProxyRuleError({ ...RULE, value: 'a\nb' })).toMatch(/line break/);
    expect(credentialProxyRuleError({ ...RULE, hosts: [] })).toMatch(/names no host/);
    expect(credentialProxyRuleError(RULE)).toBeNull();
  });

  it('refuses to create on a provider that cannot proxy', async () => {
    const fake = createFakeSandboxProvider({ mode: 'filesystem' });
    const p = withCredentialProxy(fake, { rules: async () => [RULE] });
    await expect(
      p.create({ ...BASE_SPEC, egress: GITHUB, workspaceKey: 'goal:x', tags: {} }),
    ).rejects.toThrow(/cannot proxy credentials/);
    expect(fake.calls).toEqual([]);
  });
});

describe('proxyHostsAllowed (never widens egress)', () => {
  it('open allows every host; allowHosts exact or *. suffix; block and allowCidrs none', () => {
    expect(proxyHostsAllowed({ mode: 'open', honoured: true }, ['a.com'])).toBeUndefined();
    const plan: EgressPlan = {
      mode: 'allowHosts',
      hosts: ['api.github.com', '*.npmjs.org'],
      honoured: true,
    };
    expect(proxyHostsAllowed(plan, ['api.github.com', 'registry.npmjs.org'])).toBeUndefined();
    expect(proxyHostsAllowed(plan, ['github.com'])).toBe('github.com');
    expect(proxyHostsAllowed({ mode: 'block', honoured: true }, ['a.com'])).toBe('a.com');
    expect(
      proxyHostsAllowed({ mode: 'allowCidrs', cidrs: ['1.2.3.4/32'], honoured: true }, ['a.com']),
    ).toBe('a.com');
  });
});

describe('credentialProxySupported', () => {
  it('needs both the flag and the port method, and survives the probe view', () => {
    const yes = createFakeSandboxProvider({ mode: 'memory', credentialProxy: true });
    expect(credentialProxySupported(yes)).toBe(true);
    expect(credentialProxySupported(providerView(yes, {}))).toBe(true);
    expect(credentialProxySupported(createFakeSandboxProvider({ mode: 'memory' }))).toBe(false);
    const claimsOnly: SandboxProvider = {
      ...createFakeSandboxProvider({ mode: 'memory' }),
      capabilities: { ...yes.capabilities, credentialProxy: true },
    };
    expect(credentialProxySupported(claimsOnly)).toBe(false);
    const downgraded = providerView(yes, {
      capabilities: { ...yes.capabilities, credentialProxy: false },
    });
    expect(credentialProxySupported(downgraded)).toBe(false);
  });
});
