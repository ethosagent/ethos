// Plan 08 Wave 2: the built-in provider table (`BUILTIN_SANDBOX_PROVIDERS`), the offered gate
// (Fly Machines stays out of every runtime registry until its live exec check) and the
// live-verified flag Settings badges.

import { FLY_MACHINES_MANIFEST } from '@ethosagent/execution-fly-machines';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { createFakeSandboxProvider } from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { registerBuiltinSandboxProviders, sandboxCatalog } from '../compose-sandbox';
import { providerHealthNotes } from '../sandbox-admin';
import {
  BUILTIN_SANDBOX_PROVIDERS,
  builtinFacts,
  sandboxProviderOfferError,
} from '../sandbox-builtins';

const opts = { devProviders: [], storage: new InMemoryStorage(), dataDir: '/s' };

describe('BUILTIN_SANDBOX_PROVIDERS', () => {
  it('lists the seven first-party providers', () => {
    expect(Object.keys(BUILTIN_SANDBOX_PROVIDERS).sort()).toEqual([
      'agentcore',
      'daytona',
      'docker',
      'e2b',
      'fly-machines',
      'modal',
      'vercel',
    ]);
  });

  it('Fly Machines is offered exactly when its manifest says so', () => {
    expect(BUILTIN_SANDBOX_PROVIDERS['fly-machines']?.offered).toBe(
      FLY_MACHINES_MANIFEST.offeredInSettings,
    );
    expect(FLY_MACHINES_MANIFEST.offeredInSettings).toBe(false);
  });

  it('every factory builds offline, and each declares its own provider name', async () => {
    for (const [name, b] of Object.entries(BUILTIN_SANDBOX_PROVIDERS)) {
      const config: Record<string, string> =
        name === 'agentcore'
          ? { region: 'us-east-1' }
          : name === 'fly-machines'
            ? { app: 'a' }
            : {};
      const p = await b.factory({
        config,
        secrets: new InMemorySecretsResolver(),
        logger: noopLogger,
      });
      expect(p.capabilities.provider, name).toBe(name);
      // `docker` is local: it is truly available whenever Docker is running on the machine, so only
      // the cloud providers must read as unavailable offline.
      if (name !== 'docker') expect(await p.isAvailable(), name).toBe(false);
    }
  });

  it('no first-party adapter is live-verified yet (no test:live run recorded)', () => {
    for (const [name, b] of Object.entries(BUILTIN_SANDBOX_PROVIDERS)) {
      expect(b.liveVerified, name).toBe(false);
    }
  });
});

describe('the offered gate', () => {
  it('a runtime registry never gets a provider that is not offered', () => {
    const registry = new DefaultSandboxProviderRegistry();
    registerBuiltinSandboxProviders(registry, opts);
    expect(registry.get('fly-machines')).toBeUndefined();
    expect(registry.list().sort()).toEqual([
      'agentcore',
      'daytona',
      'docker',
      'e2b',
      'modal',
      'vercel',
    ]);
  });

  it('the Settings catalog lists it from a private registry, never a runtime one (S5)', async () => {
    const runtime = new DefaultSandboxProviderRegistry();
    registerBuiltinSandboxProviders(runtime, opts);
    const before = runtime.list().sort();
    const list = await sandboxCatalog({
      ...opts,
      secrets: new InMemorySecretsResolver(),
      logger: noopLogger,
    })();
    expect(list.map((e) => e.name)).toContain('fly-machines');
    expect(runtime.list().sort()).toEqual(before);
    expect(runtime.get('fly-machines')).toBeUndefined();
  });

  it('sandboxProviderOfferError names only the not-offered built-in', () => {
    expect(sandboxProviderOfferError('fly-machines')).toMatch(/not offered yet.*live exec check/);
    for (const name of ['e2b', 'modal', 'daytona', 'vercel', 'agentcore', 'acme/cloud', 'fake']) {
      expect(sandboxProviderOfferError(name), name).toBeNull();
    }
  });

  it('builtinFacts: a plugin or unknown name is offered and not live-verified', () => {
    expect(builtinFacts('acme/cloud')).toEqual({ offered: true, liveVerified: false });
    expect(builtinFacts('fly-machines')).toEqual({ offered: false, liveVerified: false });
  });
});

describe('a factory that refuses its saved config (S6)', () => {
  it('stays listed, unavailable, with its defaults and the error; a factory refusing even its defaults is dropped', async () => {
    let first = true;
    const list = await sandboxCatalog({
      ...opts,
      secrets: new InMemorySecretsResolver(),
      logger: noopLogger,
      providers: {
        'acme/strict': () => {
          if (first) {
            first = false;
            throw new Error("networkMode must be SANDBOX, PUBLIC or VPC, got 'sandbx'");
          }
          return createFakeSandboxProvider({ mode: 'none', name: 'acme/strict' });
        },
        'acme/broken': () => {
          throw new Error('always');
        },
      },
    })();
    expect(list.find((e) => e.name === 'acme/strict')).toMatchObject({
      available: false,
      configError: "networkMode must be SANDBOX, PUBLIC or VPC, got 'sandbx'",
      capabilities: { provider: 'acme/strict' },
    });
    expect(list.find((e) => e.name === 'acme/broken')).toBeUndefined();
    expect(list.find((e) => e.name === 'e2b')?.configError).toBeUndefined();
  });

  it('the health notes carry the error first', () => {
    const notes = providerHealthNotes(
      {
        name: 'agentcore',
        capabilities: { egress: 'onoff' } as Parameters<
          typeof providerHealthNotes
        >[0]['capabilities'],
        offered: true,
        liveVerified: true,
        configError: 'bad mount',
      },
      undefined,
    );
    expect(notes).toEqual(['config refused: bad mount']);
  });
});

describe('providerHealthNotes (doctor and sandboxes.health)', () => {
  const caps = (egress: 'none' | 'cidr+domain') =>
    ({ provider: 'x', egress }) as unknown as Parameters<
      typeof providerHealthNotes
    >[0]['capabilities'];
  it('names unenforced egress, the opt-in, not offered and not live-verified', () => {
    const fly = {
      name: 'fly-machines',
      capabilities: caps('none'),
      offered: false,
      liveVerified: false,
    };
    expect(providerHealthNotes(fly, undefined)).toEqual([
      expect.stringMatching(/egress cannot be enforced.*acceptUnfilteredEgress/),
      expect.stringMatching(/not offered yet/),
      expect.stringMatching(/not live-verified/),
    ]);
    expect(providerHealthNotes(fly, { acceptUnfilteredEgress: 'true' })[0]).toMatch(
      /egress NOT enforced/,
    );
  });
  it('says Daytona storage while stopped or archived is billed and not counted (compute health note, plan T11)', () => {
    const d = {
      name: 'daytona',
      capabilities: caps('cidr+domain'),
      offered: true,
      liveVerified: true,
    };
    expect(providerHealthNotes(d, undefined)).toEqual([
      expect.stringMatching(
        /storage while stopped or archived is billed by Daytona and not counted/,
      ),
    ]);
    expect(providerHealthNotes({ ...d, name: 'modal' }, undefined)).toEqual([]);
  });
  it('is empty for an offered, verified provider that controls egress', () => {
    const e = { name: 'e2b', capabilities: caps('cidr+domain'), offered: true, liveVerified: true };
    expect(providerHealthNotes(e, undefined)).toEqual([]);
  });
});
