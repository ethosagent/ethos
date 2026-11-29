// Mirrors of the `execution.sandbox.*` definitions in @ethosagent/config (`SANDBOX_BOUNDS`,
// `SANDBOX_ENV_NAME`, `SANDBOX_MAX_COST_USD`, packages/config/src/builders/sandbox.ts).
// web-contracts cannot import packages/config, so the values are repeated here once, for the
// `config.update` schema and the Settings pane. Pinned equal to the originals by
// apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts.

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
