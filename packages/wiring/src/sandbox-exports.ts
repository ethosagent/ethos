// Cloud sandbox surface of `@ethosagent/wiring` (plan 08), re-exported by the
// barrel (index.ts) so the barrel stays within its size ceiling.

// The registry class, so app-entry commands reach it through wiring (l5-apps-through-wiring).
// The one metrics wording `ethos sandbox ls` and `ethos doctor` print.
export {
  DefaultSandboxProviderRegistry,
  formatProviderMetrics,
} from '@ethosagent/execution-sandbox';
export {
  availableWithin,
  type ComposeSandboxInput,
  composeSandbox,
  DEV_FAKE_SEED_COMMIT,
  DEV_FAKE_SEED_URL,
  DEV_SANDBOX_PROVIDERS,
  devSandboxProvidersFromEnv,
  evalCaseEndRelease,
  readSandboxMetrics,
  registerBuiltinSandboxProviders,
  type SandboxCatalogItem,
  type SandboxProviderMetrics,
  type SandboxRuntime,
  sandboxCatalog,
} from './compose-sandbox';
export type { SandboxPostureInput } from './resolve-execution-posture';
export {
  createSandboxPolicySource,
  policyOf,
  SANDBOX_POLICY_TICK_MS,
  type SandboxPolicy,
  type SandboxPolicySource,
} from './sandbox-policy';
export {
  createWorkloadRoutedBackend,
  SANDBOX_NORMAL_REFUSAL,
  sandboxRouteBackend,
} from './sandbox-workload-router';
