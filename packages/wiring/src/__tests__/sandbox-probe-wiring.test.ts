// Plan 08 S13 in wiring: a trusted plugin provider is probed at prime, the runtime runs on its
// effective capabilities, a provider whose probe fails entirely is not offered (the posture and
// the manager build both name the case), the probe re-runs only on a new package version, a
// first-party provider is probed only under `execution.sandbox.probe: true`, and the catalog and
// health report declared beside effective. Plugin pricing reaches the manager.

import type { SandboxConfig } from '@ethosagent/config';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  createFakeSandboxProvider,
  createMemoryLedger,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { SandboxProvider, SandboxProviderRegistration } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { composeSandbox } from '../compose-sandbox';
import { resolveExecutionPosture } from '../resolve-execution-posture';
import { providerHealthNotes } from '../sandbox-admin';

const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };
const ENGINEER = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as never;
const NO_SECRETS = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

/** A filesystem-only fake that claims memory hibernate (an over-claim the probe catches). */
function liar(name = 'acme/cloud'): SandboxProvider {
  const fake = createFakeSandboxProvider({ mode: 'filesystem', name, egress: 'cidr' });
  const exec: SandboxProvider['exec'] = (h, cmd, o) =>
    cmd.startsWith('curl ')
      ? (async function* () {
          yield { stream: 'exit', code: 7 } as const;
        })()
      : fake.exec(h, cmd, o);
  return Object.assign(Object.create(fake), {
    capabilities: { ...fake.capabilities, hibernate: 'memory' as const },
    exec,
  });
}

function rig(o: {
  make?: () => SandboxProvider;
  registration?: SandboxProviderRegistration;
  sandbox?: SandboxConfig;
  ledger?: ReturnType<typeof createMemoryLedger>;
  logger?: { error: (m: string) => void };
}) {
  const registry = new DefaultSandboxProviderRegistry();
  const factory = vi.fn(o.make ?? (() => liar()));
  registry.register('acme/cloud', factory, o.registration ?? { version: '1.0.0' });
  registry.register('fake', () => createFakeSandboxProvider({ mode: 'memory', egress: 'cidr' }));
  const errors: string[] = [];
  const logger = Object.assign(Object.create(noopLogger) as typeof noopLogger, {
    error: (m: string) => void errors.push(m),
  });
  const ledger = o.ledger ?? createMemoryLedger();
  const rt = composeSandbox({
    sandbox: {
      remote: 'sandbox',
      for: { engineer: 'acme/cloud' },
      trustedPlugins: ['acme'],
      ...o.sandbox,
    },
    registry,
    dataDir: '/s',
    storage: new InMemoryStorage(),
    secrets: NO_SECRETS,
    logger,
    ledger,
    startReapers: false,
    probe: 'run',
  });
  const posture = () =>
    resolveExecutionPosture({
      personality: ENGINEER,
      containerized: NOT_CONTAINERIZED,
      sshConfigured: false,
      sandbox: rt.postureInput(),
    });
  return { rt, ledger, errors, posture, factory };
}

describe('the startup probe in the runtime (S13)', () => {
  it('downgrades an over-claimed memory hibernate to filesystem and stores the probe', async () => {
    const { rt, ledger } = rig({});
    await rt.primeConfigured();
    expect(rt.capabilitiesOf('acme/cloud')?.hibernate).toBe('filesystem');
    expect((await rt.managerFor('acme/cloud')).capabilities.hibernate).toBe('filesystem');
    const stored = ledger.providerProbe('acme/cloud', '1.0.0');
    expect(stored?.status).toBe('downgraded');
    expect(stored?.findings[0]).toMatchObject({ capability: 'hibernate', effective: 'filesystem' });
    expect(
      providerHealthNotes(
        {
          name: 'acme/cloud',
          capabilities: rt.capabilitiesOf('acme/cloud') as never,
          offered: true,
          liveVerified: false,
          trusted: true,
          probed: true,
          ...(stored ? { probe: stored } : {}),
        },
        undefined,
      ),
    ).toContain(
      'probe downgraded hibernate: declared memory, effective filesystem (asked for memory, performed filesystem)',
    );
  });

  it('a provider whose probe fails entirely is not offered, and the error names the case', async () => {
    const broken = (): SandboxProvider => {
      const p = liar();
      return Object.assign(Object.create(p), {
        capabilities: p.capabilities,
        create: async () => {
          throw new Error('quota exceeded');
        },
      });
    };
    const { rt, errors, posture } = rig({ make: broken });
    await rt.primeConfigured();
    expect(posture().sandboxRefused).toEqual({
      reason: 'probe-failed',
      message: expect.stringContaining(
        "sandbox provider 'acme/cloud' failed its startup capability probe (create: quota exceeded)",
      ),
    });
    expect(errors).toEqual([
      "sandbox provider 'acme/cloud' failed its startup capability probe (create: quota exceeded); it is not offered",
    ]);
    await expect(rt.managerFor('acme/cloud')).rejects.toThrow(
      "sandbox provider 'acme/cloud' is not offered: probe create: quota exceeded",
    );
  });

  it('re-probes only on a new package version', async () => {
    const ledger = createMemoryLedger();
    const creates: string[] = [];
    const counting = () => {
      const p = liar();
      const create = p.create.bind(p);
      return Object.assign(p, {
        create: (spec: Parameters<SandboxProvider['create']>[0]) => {
          creates.push(spec.tags['ethos.probe'] ?? '');
          return create(spec);
        },
      });
    };
    await rig({ make: counting, ledger }).rt.primeConfigured();
    await rig({ make: counting, ledger }).rt.primeConfigured();
    expect(creates).toEqual(['1']);
    await rig({ make: counting, ledger, registration: { version: '1.1.0' } }).rt.primeConfigured();
    expect(creates).toEqual(['1', '1']);
  });

  it('a first-party provider is probed only under execution.sandbox.probe: true', async () => {
    const off = rig({ sandbox: { provider: 'fake', for: {} } });
    await off.rt.primeConfigured();
    expect(off.ledger.providerProbe('fake', '0.0.0')).toBeNull();
    const on = rig({ sandbox: { provider: 'fake', for: {}, probe: true } });
    await on.rt.primeConfigured();
    // The fake's shell has no curl, so its egress claim cannot be verified: fail closed.
    expect(on.ledger.providerProbe('fake', '0.0.0')?.findings).toEqual([
      expect.objectContaining({ capability: 'egress', reason: expect.stringContaining('curl') }),
    ]);
  });

  it('prices a plugin provider at its declared rate (Task 3.6)', async () => {
    const { rt } = rig({
      registration: {
        version: '1.0.0',
        pricing: { vcpuSecondUsd: 1, gibSecondUsd: 0, source: 'test', asOf: '2026-11-29' },
      },
    });
    const m = await rt.managerFor('acme/cloud');
    await m.ensureRunning('session:a');
    expect(m.workspaceCostUsd('session:a')).toBeGreaterThanOrEqual(0);
    // The rate is wired: an interval of one second at 2 vCPU costs $2.
    const price = (m as unknown as { opts: { price?: (p: string, u: unknown) => number } }).opts
      .price;
    expect(price?.('acme/cloud', { vcpu: 2, memGiB: 4, seconds: 1 })).toBe(2);
  });
});
