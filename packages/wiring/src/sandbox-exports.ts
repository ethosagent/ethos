// Cloud sandbox surface of `@ethosagent/wiring` (plan 08), re-exported by the
// barrel (index.ts) so the barrel stays within its size ceiling.

export type { SandboxActivityEvent } from '@ethosagent/execution-sandbox';
// The registry class, so app-entry commands reach it through wiring (l5-apps-through-wiring).
// The one metrics wording `ethos sandbox ls` and `ethos doctor` print, and the one
// credential-proxy refusal wording (Wave 4) config.update shares with the posture.
export {
  credentialProxyRefusalText,
  DefaultSandboxProviderRegistry,
  formatProviderMetrics,
  SANDBOX_ACTIVITY_KINDS,
  SANDBOX_WORKSPACE_ROOT,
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
export { untrustedExecutionBackendReason } from './execution-trust-gate';
export {
  type SandboxPostureInput,
  type SandboxRoutingConfig,
  sandboxNotRoutedHint,
  sandboxRoutedProvider,
  toRoutingConfig,
} from './resolve-execution-posture';
// The operator service shared by `ethos sandbox`, `ethos doctor` and the web `sandboxes.*` RPC.
export {
  activityTail,
  destroyWorkspace,
  edgeActivity,
  hibernateWorkspace,
  inspectWorkspace,
  listWorkspaces,
  locateWorkspace,
  providerHealthNotes,
  reapPlans,
  type SandboxAdminInspectArgs,
  type SandboxAdminInspectOutcome,
  type SandboxAdminRefusal,
  type SandboxDoctorReport,
  type SandboxListEntry,
  type SandboxProviderHealth,
  type SandboxReapPlan,
  type SandboxRefused,
  type SandboxWorkspaceDetail,
  sandboxHealth,
  sandboxListDoc,
  sandboxProviderNames,
  showWorkspace,
} from './sandbox-admin';
export {
  BUILTIN_SANDBOX_PROVIDERS,
  type BuiltinSandboxProvider,
  sandboxProviderOfferError,
} from './sandbox-builtins';
export {
  composeSandboxWithPlugins,
  type SandboxPluginRegistry,
  sandboxRegistryWithPlugins,
} from './sandbox-plugin-registry';
export {
  createSandboxPolicySource,
  policyOf,
  SANDBOX_POLICY_TICK_MS,
  type SandboxPolicy,
  type SandboxPolicySource,
} from './sandbox-policy';
export {
  type GuardedSandboxProviderRegistry,
  guardedSandboxProviderRegistry,
  sandboxProviderTrusted,
} from './sandbox-trust-gate';
export {
  createWorkloadRoutedBackend,
  SANDBOX_NORMAL_REFUSAL,
  sandboxRouteBackend,
} from './sandbox-workload-router';
