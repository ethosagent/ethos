// Plan 08 S14: plugin sandbox providers are default-deny. `acme/cloud` is refused with
// `sandboxRefused.reason: 'untrusted-plugin'` until `acme` is in
// `execution.sandbox.trustedPlugins`; built-ins always resolve; registration always succeeds
// and the gate runs when the runtime resolves (an untrusted factory is never built).

import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  createFakeSandboxProvider,
  createMemoryLedger,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { SandboxProviderFactory } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { composeSandbox } from '../compose-sandbox';
import { resolveExecutionPosture } from '../resolve-execution-posture';
import { guardedSandboxProviderRegistry, sandboxProviderTrusted } from '../sandbox-trust-gate';

const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };
const ENGINEER = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as never;
const logger = noopLogger;
const NO_SECRETS = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

function rig(trustedPlugins?: string[]) {
  const registry = new DefaultSandboxProviderRegistry();
  const factory = vi.fn<SandboxProviderFactory>(() =>
    createFakeSandboxProvider({ mode: 'filesystem', name: 'acme/cloud', egress: 'cidr' }),
  );
  // Registration always succeeds, trusted or not.
  registry.register('acme/cloud', factory);
  registry.register('fake', () => createFakeSandboxProvider({ mode: 'filesystem' }));
  const rt = composeSandbox({
    sandbox: {
      remote: 'sandbox',
      provider: 'fake',
      for: { engineer: 'acme/cloud' },
      ...(trustedPlugins ? { trustedPlugins } : {}),
    },
    registry,
    dataDir: '/s',
    storage: new InMemoryStorage(),
    secrets: NO_SECRETS,
    logger,
    ledger: createMemoryLedger(),
    startReapers: false,
  });
  const posture = async () => {
    await rt.primeConfigured();
    return resolveExecutionPosture({
      personality: ENGINEER,
      containerized: NOT_CONTAINERIZED,
      sshConfigured: false,
      sandbox: rt.postureInput(),
    });
  };
  return { registry, factory, rt, posture };
}

describe('sandboxProviderTrusted', () => {
  it('trusts every built-in and a plugin only when its id is listed', () => {
    expect(sandboxProviderTrusted('e2b', undefined)).toBe(true);
    expect(sandboxProviderTrusted('acme/cloud', ['acme'])).toBe(true);
    expect(sandboxProviderTrusted('acme/cloud', ['acm', 'acme-2'])).toBe(false);
  });

  it('fails closed on an absent, empty or malformed list', () => {
    for (const list of [undefined, null, [], 'acme', { acme: true }]) {
      expect(sandboxProviderTrusted('acme/cloud', list)).toBe(false);
    }
  });

  it('the guarded registry hides an untrusted plugin from get, never from register or list', () => {
    const inner = new DefaultSandboxProviderRegistry();
    let trusted: string[] = [];
    const g = guardedSandboxProviderRegistry(inner, () => trusted);
    const f: SandboxProviderFactory = () => createFakeSandboxProvider({ mode: 'none' });
    g.register('acme/cloud', f);
    expect(g.list()).toEqual(['acme/cloud']);
    expect(g.registered('acme/cloud')).toBe(true);
    expect(g.get('acme/cloud')).toBeUndefined();
    trusted = ['acme'];
    expect(g.get('acme/cloud')).toBe(f);
  });
});

describe('the trust gate at resolve time (composeSandbox)', () => {
  it("refuses acme/cloud with 'untrusted-plugin' and never builds its factory", async () => {
    const { factory, posture, rt } = rig();
    const p = await posture();
    expect(p.backend).toBe('sandbox');
    expect(p.sandboxRefused).toEqual({
      reason: 'untrusted-plugin',
      message: expect.stringContaining(
        "sandbox provider 'acme/cloud' comes from plugin 'acme', which is not in execution.sandbox.trustedPlugins",
      ),
    });
    await expect(rt.managerFor('acme/cloud')).rejects.toThrow(
      /not in execution\.sandbox\.trustedPlugins/,
    );
    expect(factory).not.toHaveBeenCalled();
  });

  it('another plugin being trusted does not trust acme', async () => {
    expect((await rig(['other']).posture()).sandboxRefused?.reason).toBe('untrusted-plugin');
  });

  it('resolves once acme is listed', async () => {
    const { factory, posture } = rig(['acme']);
    const p = await posture();
    expect(p.sandboxRefused).toBeUndefined();
    expect(factory).toHaveBeenCalled();
  });

  it('built-ins always resolve, whatever the list says', () => {
    const { rt } = rig([]);
    expect(rt.known('fake')).toBe(true);
    expect(rt.known('acme/cloud')).toBe(false);
  });
});
