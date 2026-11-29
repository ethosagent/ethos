// @ethosagent/execution-sandbox — cloud sandbox execution over any
// `SandboxProvider` (packages/types/src/sandbox-provider.ts; plan 08).

export { type SandboxBackendOptions, SandboxExecutionBackend } from './backend';
export { type ActiveInterval, activeSeconds, SandboxIntervalOverlapError } from './cost';
export {
  egressPlan,
  hostMatchesCeiling,
  isCidr,
  METADATA_DENY,
  type NetworkPolicy,
} from './egress';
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
  type NewSandboxRow,
  newRow,
  type SandboxEvent,
  type SandboxInterval,
  SandboxIntervalOpenError,
  type SandboxLedgerPort,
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
  type OrphanSweepPlan,
  SandboxOrphanReaper,
  type SandboxOrphanReaperOptions,
} from './orphan-reaper';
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
  prepareSecrets,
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
  shellWord,
} from './seed';
export { chooseSnapshotMode } from './snapshot-mode';
