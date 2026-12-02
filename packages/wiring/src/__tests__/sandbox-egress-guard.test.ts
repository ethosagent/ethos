// Plan sandbox-closeout T4: composeSandbox wraps every provider in `withEgressGuard`
// (extensions/execution-sandbox/src/egress-guard.ts), so an egress `none` provider gets no box
// without `execution.sandbox.providers.<name>.acceptUnfilteredEgress: true`, built-in or plugin.

import {
  AGENTCORE_ACCESS_KEY_ID_REF,
  AGENTCORE_SECRET_ACCESS_KEY_REF,
  createAgentCoreSandboxProvider,
} from '@ethosagent/execution-agentcore';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  createFakeSandboxProvider,
  createMemoryLedger,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { composeSandbox } from '../compose-sandbox';

const vault = (values: Record<string, string>): SecretsResolver => ({
  get: async (k) => values[k] ?? null,
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => Object.keys(values),
});

function rig(
  register: (registry: DefaultSandboxProviderRegistry) => void,
  sandbox: Record<string, unknown>,
  secrets: Record<string, string> = {},
  probe?: 'run',
) {
  const registry = new DefaultSandboxProviderRegistry();
  register(registry);
  return composeSandbox({
    sandbox: { remote: 'sandbox', ...sandbox } as never,
    registry,
    dataDir: '/s',
    storage: new InMemoryStorage(),
    secrets: vault(secrets),
    logger: noopLogger,
    ledger: createMemoryLedger(),
    startReapers: false,
    ...(probe ? { probe } : {}),
  });
}

describe('egress guard composition', () => {
  it('a fake provider with egress none is refused without the opt-in, with zero create calls', async () => {
    let fake: FakeSandboxProvider | undefined;
    const rt = rig(
      (r) =>
        r.register('fake', () => {
          fake = createFakeSandboxProvider({ mode: 'filesystem', egress: 'none' });
          return fake;
        }),
      { provider: 'fake' },
    );
    const manager = await rt.managerFor('fake');
    await expect(manager.ensureRunning('goal:g1')).rejects.toThrow(
      /execution\.sandbox\.providers\.fake\.acceptUnfilteredEgress/,
    );
    expect(fake?.calls.filter((c) => c.method === 'create')).toEqual([]);
    await rt.dispose();
  });

  it('with the opt-in the box is created', async () => {
    let fake: FakeSandboxProvider | undefined;
    const rt = rig(
      (r) =>
        r.register('fake', () => {
          fake = createFakeSandboxProvider({ mode: 'filesystem', egress: 'none' });
          return fake;
        }),
      { provider: 'fake', providers: { fake: { acceptUnfilteredEgress: 'true' } } },
    );
    const manager = await rt.managerFor('fake');
    await manager.ensureRunning('goal:g1');
    expect(fake?.calls.filter((c) => c.method === 'create')).toHaveLength(1);
    await rt.dispose();
  });

  it('a cidr provider needs no opt-in', async () => {
    let fake: FakeSandboxProvider | undefined;
    const rt = rig(
      (r) =>
        r.register('fake', () => {
          fake = createFakeSandboxProvider({ mode: 'filesystem', egress: 'cidr' });
          return fake;
        }),
      { provider: 'fake' },
    );
    await (await rt.managerFor('fake')).ensureRunning('goal:g1');
    expect(fake?.calls.filter((c) => c.method === 'create')).toHaveLength(1);
    await rt.dispose();
  });

  it('agentcore PUBLIC without the opt-in is refused before any client call', async () => {
    let clientBuilds = 0;
    const rt = rig(
      (r) =>
        r.register('agentcore', (ctx) =>
          createAgentCoreSandboxProvider(ctx, {
            client: () => {
              clientBuilds += 1;
              throw new Error('the AgentCore client must not be built');
            },
          }),
        ),
      {
        provider: 'agentcore',
        providers: { agentcore: { region: 'us-east-1', networkMode: 'PUBLIC' } },
      },
      {
        [AGENTCORE_ACCESS_KEY_ID_REF]: 'AKIATESTKEY0123456789',
        [AGENTCORE_SECRET_ACCESS_KEY_REF]: 'secret-0123456789abcdef',
      },
    );
    const manager = await rt.managerFor('agentcore');
    await expect(manager.ensureRunning('goal:g1')).rejects.toThrow(
      /execution\.sandbox\.providers\.agentcore\.acceptUnfilteredEgress/,
    );
    expect(clientBuilds).toBe(0);
    await rt.dispose();
  });

  describe('the startup probe of a plugin provider', () => {
    const plugin = (acceptUnfilteredEgress?: string) => {
      const made: { fake?: FakeSandboxProvider } = {};
      const rt = rig(
        (r) =>
          r.register(
            'acme/cloud',
            () => {
              made.fake = createFakeSandboxProvider({
                mode: 'filesystem',
                name: 'acme/cloud',
                egress: 'none',
              });
              return made.fake;
            },
            { version: '1.0.0' },
          ),
        {
          provider: 'acme/cloud',
          trustedPlugins: ['acme'],
          ...(acceptUnfilteredEgress
            ? { providers: { 'acme/cloud': { acceptUnfilteredEgress } } }
            : {}),
        },
        {},
        'run',
      );
      return { rt, made };
    };
    const creates = (f?: FakeSandboxProvider) => f?.calls.filter((c) => c.method === 'create');

    it('an egress none plugin gets no probe box without the opt-in and is not offered', async () => {
      const { rt, made } = plugin();
      await rt.primeConfigured();
      expect(creates(made.fake)).toEqual([]);
      await expect(rt.managerFor('acme/cloud')).rejects.toThrow(/not offered/);
      await rt.dispose();
    });

    it('with the opt-in the probe creates its box', async () => {
      const { rt, made } = plugin('true');
      await rt.primeConfigured();
      expect(creates(made.fake)?.length).toBeGreaterThan(0);
      await rt.dispose();
    });
  });
});
