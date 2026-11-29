// Mirrors of the `execution.sandbox.*` definitions in @ethosagent/config (`SANDBOX_BOUNDS`,
// `SANDBOX_ENV_NAME`, `SANDBOX_MAX_COST_USD`, `SANDBOX_SEED_DEPTH`, `SANDBOX_PROVIDER_FIELDS`,
// packages/config/src/builders/sandbox.ts).
// web-contracts cannot import packages/config, so the values are repeated here once, for the
// `config.update` schema and the Settings pane. Pinned equal to the originals by
// apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts.

import { SANDBOX_WORKLOAD_KINDS } from '@ethosagent/types';

/** Integer bounds of every numeric `execution.sandbox.*` key. */
export const SandboxBounds = {
  idleMinutes: { min: 2, max: 120 },
  backstopExtraMinutes: { min: 1, max: 60 },
  retainHours: { min: 0, max: 8760 },
  snapshotTtlHours: { min: 1, max: 8760 },
  cpu: { min: 1, max: 8 },
  memoryMb: { min: 512, max: 65_536 },
} as const;

/** `execution.sandbox.maxCostUsd` ceiling; the value must also be above 0. */
export const SandboxMaxCostUsd = 1_000_000;

/** An `execution.sandbox.env.<NAME>` variable name. */
export const SandboxEnvNameRegex = /^[A-Z_][A-Z0-9_]*$/;

/** `execution.sandbox.activity.bufferLines` bounds (mirror of `SANDBOX_ACTIVITY_BUFFER_LINES`). */
export const SandboxActivityBufferLines = { min: 50, max: 5000 } as const;

/** `execution.sandbox.seed.git.depth` bounds. */
export const SandboxSeedDepth = { min: 1, max: 1000 } as const;

/** `execution.sandbox.workloads` kinds, in the default order (all four); the types constant. */
export const SandboxWorkloadKinds = SANDBOX_WORKLOAD_KINDS;

/** One `execution.sandbox.providers.<name>.<field>` key (`SandboxProviderField` minus its validator). */
export interface SandboxProviderFieldSpec {
  kind: 'secret' | 'host' | 'template';
  /** Write-only: `config.get` returns only a redacted preview (`providerPreviews`). */
  secret?: true;
}

/**
 * Every per-provider key, by provider then field: the mirror of `SANDBOX_PROVIDER_FIELDS`. The
 * `config.get`/`config.update` provider blocks, the Settings form, patch, index rows, applies
 * badges and the provider pane are all driven from it, so a new provider is one entry here plus
 * its labels (apps/web `lib/sandbox-provider-labels.ts`).
 */
export const SandboxProviderFields: Readonly<
  Record<string, Readonly<Record<string, SandboxProviderFieldSpec>>>
> = {
  e2b: {
    apiKey: { kind: 'secret', secret: true },
    domain: { kind: 'host' },
    template: { kind: 'template' },
  },
};

/** Mirror of `sandboxDomainError`: a bare hostname, no `*.` pattern. */
export const SandboxDomainRegex =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
