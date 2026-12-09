// @ethosagent/execution-sandbox — cloud sandbox execution over any
// `SandboxProvider` (packages/types/src/sandbox-provider.ts; plan 08).

export {
  ACTIVITY_BUFFER_DEFAULT,
  ACTIVITY_LINE_MAX,
  ACTIVITY_MAX_KEYS,
  ActivityFeed,
  type ActivityFeedOptions,
  type ActivityReader,
  SANDBOX_ACTIVITY_KINDS,
  type SandboxActivityEntry,
  type SandboxActivityEvent,
  scrubbedActivity,
  scrubbedReader,
} from './activity-feed';
export { type SandboxBackendOptions, SandboxExecutionBackend } from './backend';
export { DEPLOYMENT_DEFAULT_TEMPLATE, explicitTemplate } from './box-spec';
export {
  ALL_V4,
  openAsV4Allowlist,
  parseV4,
  subtractV4,
  type V4Allowlist,
  type V4Range,
  v4RangeToCidrs,
} from './cidr';
export { type ActiveInterval, activeSeconds, SandboxIntervalOverlapError } from './cost';
export {
  type CredentialProxyOptions,
  credentialProxyRefusalText,
  credentialProxyRuleError,
  credentialProxySupported,
  proxyHostsAllowed,
  withCredentialProxy,
} from './credential-proxy';
export { type ProviderViewOptions, providerView } from './effective-provider';
export {
  acceptsUnfilteredEgress,
  denyBeyondFloor,
  egressPlan,
  hostMatchesCeiling,
  isCidr,
  isOwnerOpenEgress,
  METADATA_DENY,
  type NetworkPolicy,
  overlapsMetadataFloor,
  ownerOpenEgress,
  UNFILTERED_EGRESS_WARNING,
} from './egress';
export { type EgressGuardOptions, withEgressGuard } from './egress-guard';
export {
  SandboxBudgetError,
  SandboxHolderError,
  SandboxSecretMissingError,
  SandboxWorkspaceLostError,
  SandboxWorkspaceRequiredError,
} from './errors';
export { shortHash, workspaceHash } from './hash';
export {
  type IdlePolicy,
  SandboxIdleReaper,
  type SandboxIdleReaperOptions,
} from './idle-reaper';
export {
  ASLEEP_ACTIVITY_LINES,
  createSandboxInspector,
  formatActivity,
  type InspectAction,
  type InspectGuard,
  type InspectOutcome,
  type InspectResolve,
  type SandboxInspector,
  type SandboxInspectorOptions,
} from './inspect';
export {
  ALL_SANDBOX_STATES,
  type NewSandboxRow,
  newRow,
  type ProviderProbeFinding,
  type ProviderProbeResult,
  type SandboxEvent,
  type SandboxInterval,
  SandboxIntervalOpenError,
  type SandboxLedgerPort,
  type SandboxProviderStats,
  type SandboxRow,
  type SandboxRowPatch,
  type SandboxState,
  type SeedSnapshotRow,
} from './ledger-port';
export {
  type SandboxExecContext,
  SandboxLifecycleManager,
  type SandboxManagerOptions,
} from './manager';
export {
  formatProviderMetrics,
  percentile,
  providerMetrics,
  type SandboxProviderMetrics,
} from './metrics';
export {
  type OrphanSweepPlan,
  SandboxOrphanReaper,
  type SandboxOrphanReaperOptions,
} from './orphan-reaper';
export {
  declaredKey,
  effectiveCapabilities,
  PROBE_TAG,
  type ProbeOptions,
  probeOnce,
  probeProvider,
  storedProbeFor,
} from './probe';
export {
  callbackStreamToChunks,
  callWith,
  cappedSink,
  createdAtOrNow,
  type EnsureWorkspaceRootOptions,
  EXEC_OUTPUT_CAP,
  EXEC_TRUNCATION_MARKER,
  type ExecSink,
  ensureWorkspaceRoot,
  isGone,
  type MappedError,
  matchesTags,
  memoizeUntilReject,
  narrowFor,
  type ProviderErrorTables,
  providerErrorMapper,
  proxyBindError,
  rulesByHost,
  type SafeParser,
} from './provider-helpers';
export { DefaultSandboxProviderRegistry } from './provider-registry';
export {
  FILESYSTEM_RESTORE_NOTE,
  RECREATED_LOST_NOTE,
  RECREATED_NO_HIBERNATE_NOTE,
} from './restore-note';
export {
  type GoalEndStatus,
  type RetentionDecision,
  type RetentionInput,
  retentionFor,
} from './retention';
export {
  createInjectedScrubber,
  type InjectedScrubber,
  MIN_SCRUBBABLE_SECRET_LENGTH,
  PreparedSecrets,
  preparedScrub,
  prepareSecrets,
  resolveBoundValues,
  ShortSecretError,
  scrubInjected,
} from './secret-scrub';
export {
  CREDENTIAL_HELPER,
  createSeedEngine,
  DEFAULT_SEED_COMMANDS,
  parsePktLines,
  type ResolveRemoteRef,
  refFromAdvertisement,
  resolveRemoteRef,
  SandboxSeedError,
  type SeedApplyContext,
  type SeedCommandInput,
  type SeedCommands,
  type SeedEngine,
  type SeedOptions,
  type SeedOutcome,
  type SeedPrep,
  seedUrlError,
  seedUrlHash,
  shellQuote,
  shellWord,
} from './seed';
export { chooseSnapshotMode } from './snapshot-mode';
export { SANDBOX_WORKSPACE_ROOT } from './workspace-root';
