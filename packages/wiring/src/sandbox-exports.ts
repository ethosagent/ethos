// Cloud sandbox surface of `@ethosagent/wiring` (plan 08), re-exported by the
// barrel (index.ts) so the barrel stays within its size ceiling.

// The registry class, so app-entry commands reach it through wiring (l5-apps-through-wiring).
export { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
export {
  availableWithin,
  type ComposeSandboxInput,
  composeSandbox,
  DEV_SANDBOX_PROVIDERS,
  devSandboxProvidersFromEnv,
  registerBuiltinSandboxProviders,
  type SandboxCatalogItem,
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
  WAVE0_SANDBOX_WORKLOADS,
} from './sandbox-workload-router';
