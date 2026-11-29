// Settings -> Execution -> Sandbox: form shape, patch and provider-capability logic
// (plan 08-sandbox-providers Task 0.10). Pure, so every rule is testable without a DOM.

import type { rpc } from '../../../rpc';
import { type ConfigGetData, type ConfigUpdatePatch, strOrNull } from './config-types';

/** One row of `execution.sandboxProviders`: the contract's own type, never a copy. */
export type SandboxProviderView = Awaited<
  ReturnType<typeof rpc.execution.sandboxProviders>
>[number];

/**
 * The documented defaults of the keys that have one (`SANDBOX_DEFAULTS` in
 * `packages/config/src/builders/sandbox.ts`; apps/web does not depend on that package, so
 * `sandbox-settings.test.ts` pins this copy to it). A value equal to its default saves as
 * `null`, which deletes the key: an untouched page must not write default lines.
 */
export const SANDBOX_FORM_DEFAULTS = {
  idleMinutes: 5,
  backstopExtraMinutes: 5,
  retainHours: 24,
  cpu: 2,
  memoryMb: 4096,
} as const;

export interface SandboxFormValues {
  remote: 'ssh' | 'sandbox';
  /** Blank = no deployment default provider. */
  provider: string;
  /** Read-only here; the personality editor writes it. Never sent by `buildSandboxPatch`. */
  for: Record<string, string>;
  idleMinutes: number | null;
  backstopExtraMinutes: number | null;
  retainHours: number | null;
  /** null = derived (retainHours x 7). */
  snapshotTtlHours: number | null;
  maxCostUsd: number | null;
  egressAllow: string[];
  region: string;
  template: string;
  cpu: number | null;
  memoryMb: number | null;
  /** NAME -> '' keeps the stored value, text replaces it, null removes the variable. */
  env: Record<string, string | null>;
  /** NAME -> redacted preview of the stored value. Display only; never sent. */
  envPreviews: Record<string, string | null>;
}

export function sandboxFormFromConfig(d: ConfigGetData['executionSandbox']): SandboxFormValues {
  const env: Record<string, string | null> = {};
  for (const name of Object.keys(d.envPreviews)) env[name] = '';
  return {
    remote: d.remote,
    provider: d.provider ?? '',
    for: { ...d.for },
    idleMinutes: d.idleMinutes,
    backstopExtraMinutes: d.backstopExtraMinutes,
    retainHours: d.retainHours,
    snapshotTtlHours: d.snapshotTtlHours,
    maxCostUsd: d.maxCostUsd,
    egressAllow: [...d.egressAllow],
    region: d.region ?? '',
    template: d.template ?? '',
    cpu: d.cpu,
    memoryMb: d.memoryMb,
    env,
    envPreviews: { ...d.envPreviews },
  };
}

const orNull = (v: number | null, def: number): number | null =>
  v === null || v === def ? null : v;

/** The `executionSandbox` block of `config.update`. `for` is deliberately absent. */
export function buildSandboxPatch(
  s: SandboxFormValues,
): NonNullable<ConfigUpdatePatch['executionSandbox']> {
  return {
    remote: s.remote === 'sandbox' ? 'sandbox' : null,
    provider: strOrNull(s.provider),
    idleMinutes: orNull(s.idleMinutes, SANDBOX_FORM_DEFAULTS.idleMinutes),
    backstopExtraMinutes: orNull(
      s.backstopExtraMinutes,
      SANDBOX_FORM_DEFAULTS.backstopExtraMinutes,
    ),
    retainHours: orNull(s.retainHours, SANDBOX_FORM_DEFAULTS.retainHours),
    snapshotTtlHours: s.snapshotTtlHours,
    maxCostUsd: s.maxCostUsd,
    egressAllow: s.egressAllow.length > 0 ? s.egressAllow : null,
    region: strOrNull(s.region),
    template: strOrNull(s.template),
    cpu: orNull(s.cpu, SANDBOX_FORM_DEFAULTS.cpu),
    memoryMb: orNull(s.memoryMb, SANDBOX_FORM_DEFAULTS.memoryMb),
    env: { ...s.env },
  };
}

export interface SandboxControlState {
  /** The provider cannot pin a region. */
  regionDisabled: boolean;
  /** The provider has no idle backstop of its own, so the extra minutes mean nothing. */
  backstopDisabled: boolean;
  /** The provider cannot allow named hosts: an allowlist falls back to block-all (honoured: false). */
  egressUnhonoured: boolean;
}

/** Which controls the selected provider's declared capabilities leave without effect. */
export function sandboxControlState(p: SandboxProviderView | undefined): SandboxControlState {
  if (!p) return { regionDisabled: false, backstopDisabled: false, egressUnhonoured: false };
  const c = p.capabilities;
  return {
    regionDisabled: c.regions === 'unpinnable',
    backstopDisabled: c.idleBackstop === 'none',
    egressUnhonoured: c.egress !== 'domain' && c.egress !== 'cidr+domain',
  };
}
