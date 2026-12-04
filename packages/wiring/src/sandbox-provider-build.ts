// Building one sandbox provider for a runtime (plan 08 Wave 3), out of compose-sandbox.ts for the
// size gate. In order:
//
//   1. the trust gate: an untrusted plugin provider is never built (`guardedSandboxProviderRegistry`,
//      sandbox-trust-gate.ts), so its factory, `isAvailable()` and the probe never run;
//   2. the plugin's declared settings applied to its saved keys (`pluginSandboxProviderConfig`,
//      @ethosagent/config): refused values and undeclared keys are logged, never passed;
//   3. the factory;
//   4. the startup capability probe (`probeOnce`, @ethosagent/execution-sandbox): always for a
//      plugin provider, for a first-party one only under `execution.sandbox.probe: true` (S13).
//      In `read` mode (one-shot CLI commands, doctor) a stored result is used and none is run.
//      A provider whose probe failed is not offered: its name maps to the failure, which the
//      posture refuses with `probe-failed` and the manager build refuses by name. Otherwise the
//      runtime holds a `providerView` whose capabilities are `effectiveCapabilities`.
//
// The probe runs over `withEgressGuard` (pinned by `__tests__/sandbox-egress-guard.test.ts`).
// Pinned by `__tests__/sandbox-trust-gate.test.ts` and `__tests__/sandbox-probe-wiring.test.ts`.

import {
  pluginSandboxProviderConfig,
  type ResolvedSandboxConfig,
  sandboxPluginOf,
  sandboxProviderFactoryConfig,
} from '@ethosagent/config';
import {
  acceptsUnfilteredEgress,
  declaredKey,
  effectiveCapabilities,
  type ProviderProbeResult,
  probeOnce,
  providerView,
  type SandboxLedgerPort,
  storedProbeFor,
  withEgressGuard,
} from '@ethosagent/execution-sandbox';
import type {
  Logger,
  SandboxProvider,
  SandboxProviderRegistration,
  SecretsResolver,
} from '@ethosagent/types';
import { type GuardedSandboxProviderRegistry, untrustedReason } from './sandbox-trust-gate';

/** The version a provider without a registered one is probed under. */
export const UNVERSIONED = '0.0.0';

export interface BuiltSandboxProvider {
  provider: SandboxProvider;
  registration: SandboxProviderRegistration | undefined;
  probe: ProviderProbeResult | null;
  /** Set when the probe could not run a box at all: the provider is not offered. */
  probeFailure?: string;
  /** The bounded `isAvailable()` answer, when the build already asked (before a probe run). */
  available?: boolean;
}

export interface SandboxProviderBuildDeps {
  registry: GuardedSandboxProviderRegistry;
  cfg: ResolvedSandboxConfig;
  secrets: SecretsResolver;
  logger: Logger;
  ledger: () => Promise<Pick<SandboxLedgerPort, 'providerProbe' | 'recordProviderProbe'>>;
  /** `run` probes when no stored result answers; `read` only reads one. */
  probe: 'run' | 'read';
  /** Bounded `isAvailable()` (compose-sandbox's `availableWithin`). */
  available: (p: SandboxProvider) => Promise<boolean>;
}

/** Whether the startup probe applies to this provider (S13). */
export function probes(name: string, cfg: ResolvedSandboxConfig): boolean {
  return sandboxPluginOf(name) !== undefined || cfg.probe;
}

export async function buildSandboxProvider(
  name: string,
  d: SandboxProviderBuildDeps,
): Promise<BuiltSandboxProvider> {
  const factory = d.registry.get(name);
  if (!factory) {
    throw new Error(
      untrustedReason(name, d.cfg.trustedPlugins) ?? `sandbox provider '${name}' is not registered`,
    );
  }
  const registration = d.registry.describe?.(name);
  if (sandboxPluginOf(name) !== undefined) {
    const checked = pluginSandboxProviderConfig(
      name,
      registration?.settings,
      d.cfg.providers[name],
    );
    for (const e of checked.errors) d.logger.warn(e);
    for (const key of checked.unclaimed) {
      d.logger.warn(`${key}: not a setting ${name} declares; ignored (unclaimed).`);
    }
  }
  const built = await factory({
    config: sandboxProviderFactoryConfig(d.cfg, name, registration?.settings),
    secrets: d.secrets,
    logger: d.logger,
  });
  if (!probes(name, d.cfg)) return { provider: built, registration, probe: null };

  const version = registration?.version ?? UNVERSIONED;
  const ledger = await d.ledger();
  // A stored probe answers only for the claim set it probed (a setting can change the claims).
  let probe = storedProbeFor(ledger, name, version, built.capabilities);
  let available: boolean | undefined;
  if (d.probe === 'run' && (probe === null || probe.status === 'failed')) {
    // Asked once, bounded; the probe reuses the answer and the stored read (no second of either).
    available = await d.available(built);
    if (available) {
      d.logger.info('sandbox provider: running the startup capability probe', { name, version });
      probe = await probeOnce({
        ledger,
        // The guard first: an egress `none` provider gets no probe box without its opt-in, so the
        // probe fails closed and the provider is not offered (egress-guard.ts).
        provider: withEgressGuard(built, {
          acceptUnfiltered: acceptsUnfilteredEgress(d.cfg.providers[name]),
        }),
        stored: probe,
        options: { version, logger: d.logger, available },
      });
    }
  }
  const asked = available !== undefined ? { available } : {};
  if (probe?.status === 'failed') {
    const why = `${probe.failure?.step ?? 'probe'}: ${probe.failure?.error ?? 'failed'}`;
    d.logger.error(
      `sandbox provider '${name}' failed its startup capability probe (${why}); it is not offered`,
    );
    return { provider: built, registration, probe, probeFailure: why, ...asked };
  }
  for (const f of probe?.findings ?? []) {
    d.logger.warn(
      `sandbox provider '${name}': ${f.capability} declared ${String(f.declared)}, probed ${String(f.effective)} (${f.reason}); downgraded`,
    );
  }
  const effective = effectiveCapabilities(built.capabilities, probe);
  const provider =
    declaredKey(effective) === declaredKey(built.capabilities)
      ? built
      : providerView(built, { capabilities: effective });
  return { provider, registration, probe, ...asked };
}
