// The ledger port (plan 07 D5 and Task 2.3, plan 08 Task 0.5): one row per
// workspace key, fenced by its holder (a goal run lease, or
// `process:<pid>:<boot>`). Declared here by its one consumer, the lifecycle
// manager, which is the only writer (plan 08 S4). Two implementations run
// the shared `ledgerPortSuite`: `createMemoryLedger` (./memory-ledger) and
// `SQLiteSandboxLedger` (@ethosagent/sandbox-ledger). Synchronous, because
// the SQLite shim is.

import type { HibernateMode } from '@ethosagent/types';

/** Every ledger row state; `listByState(ALL_SANDBOX_STATES)` reads every row. */
export const ALL_SANDBOX_STATES = [
  'creating',
  'running',
  'hibernating',
  'hibernated',
  'restoring',
  'destroying',
  'destroyed',
  'lost',
  'error',
] as const;

export type SandboxState = (typeof ALL_SANDBOX_STATES)[number];

export interface SandboxRow {
  workspaceKey: string;
  provider: string;
  providerSandboxId: string | null;
  state: SandboxState;
  snapshotRef: string | null;
  snapshotMode: HibernateMode | null;
  snapshotExpiresAt: number | null;
  holder: string | null;
  holderHeartbeatAt: number | null;
  region: string | null;
  template: string;
  cpu: number;
  memoryMb: number;
  createdAt: number;
  lastExecAt: number | null;
  /** 1 once any exec in this box carried a bound secret (plan 07 D8). */
  secretEpoch: number;
  retainUntil: number | null;
  pinned: boolean;
}

export type NewSandboxRow = Pick<
  SandboxRow,
  'workspaceKey' | 'provider' | 'template' | 'cpu' | 'memoryMb' | 'createdAt'
> &
  Partial<Pick<SandboxRow, 'holder' | 'holderHeartbeatAt' | 'region'>>;

/** Fields a transition or patch may set. `workspaceKey`, `provider`, `createdAt` never change. */
export type SandboxRowPatch = Partial<
  Omit<SandboxRow, 'workspaceKey' | 'provider' | 'createdAt' | 'state'>
>;

export interface SandboxInterval {
  id: number;
  workspaceKey: string;
  startedAt: number;
  endedAt: number | null;
  cause: string;
  vcpu: number;
  memoryMb: number;
}

export interface SandboxEvent {
  workspaceKey: string;
  kind: string;
  durationMs: number | null;
  ok: boolean;
  detail: string | null;
  createdAt: number;
}

export interface SeedSnapshotRow {
  provider: string;
  urlHash: string;
  commitSha: string;
  snapshotRef: string;
  createdAt: number;
  expiresAt: number | null;
}

/** One over-claimed capability the startup probe downgraded (plan 08 S13, `effectiveCapabilities`). */
export interface ProviderProbeFinding {
  capability: 'hibernate' | 'egress' | 'stdin';
  declared: string | boolean;
  effective: string | boolean;
  reason: string;
}

/**
 * One startup probe of a provider at one package version (plan 08 S13, `probeProvider`),
 * stored in `provider_probes` so the probe re-runs only when the version changes. `failed`:
 * the probe could not run a box at all (`failure` names the step); the provider is not offered.
 */
export interface ProviderProbeResult {
  provider: string;
  version: string;
  ranAt: number;
  status: 'passed' | 'downgraded' | 'failed';
  findings: ProviderProbeFinding[];
  failure?: { step: string; error: string };
  /** The declared capabilities probed (`declaredKey`); a different claim set re-probes. */
  declaredKey?: string;
}

/**
 * One provider's ledger aggregates (plan 08 Task 1.6, `providerMetrics`): rows not destroyed,
 * successful restore durations, pause refusals (failed `hibernate` other than `not_found`),
 * `downgrade` events and seed snapshot rows. Events count when their key's row is the provider's.
 */
export interface SandboxProviderStats {
  workspaces: number;
  /** Successful `restore` events with a duration, any order (the percentile sample). */
  restoreDurationsMs: number[];
  pauseRefusals: number;
  downgrades: number;
  seedSnapshots: number;
}

export interface SandboxLedgerPort {
  /** A random id created once and persisted; tags every box this deployment creates. */
  deploymentId(): string;
  getByKey(key: string): SandboxRow | null;
  /** The live (not destroyed) row whose box has this provider id. */
  findByProviderId(provider: string, providerSandboxId: string): SandboxRow | null;
  /** Insert a `creating` row. False when the key already has a row. */
  insertCreating(row: NewSandboxRow): boolean;
  /**
   * Take the holder slot: succeeds when it is free, already ours, or its
   * heartbeat is older than `staleMs`. One conditional write.
   */
  claim(key: string, holder: string, staleMs: number, now: number): boolean;
  /** Refresh our heartbeat; false when we no longer hold the row. */
  heartbeat(key: string, holder: string, now: number): boolean;
  /** `heartbeat` for every `[key, holder]` in one write batch; returns the keys no longer held. */
  heartbeatMany(held: ReadonlyArray<readonly [string, string]>, now: number): string[];
  /**
   * CAS on state (and holder, when given): moves `from` → `to` and applies
   * `patch` in the same write. `holder === undefined` skips the holder check.
   */
  transition(
    key: string,
    holder: string | undefined,
    from: readonly SandboxState[],
    to: SandboxState,
    patch?: SandboxRowPatch,
  ): boolean;
  /** Unconditional field update (last exec time, secret epoch, pin). */
  patch(key: string, patch: SandboxRowPatch): void;
  /** Throws when the key already has an open interval: intervals never overlap. */
  openInterval(key: string, startedAt: number, cause: string, vcpu: number, memoryMb: number): void;
  /** Close the open interval, if any. */
  closeInterval(key: string, endedAt: number): void;
  intervals(key: string): SandboxInterval[];
  /** The open interval's `startedAt`, or null when none is open. */
  openIntervalStart(key: string): number | null;
  /** Rows in any of `states` (of `provider`, when given), ordered by `created_at`, then insertion order. */
  listByState(states: readonly SandboxState[], provider?: string): SandboxRow[];
  recordEvent(event: SandboxEvent): void;
  events(key: string): SandboxEvent[];
  /** `SandboxProviderStats` in a fixed number of reads, never one per row (SQLite: `GROUP BY`). */
  providerStats(provider: string): SandboxProviderStats;
  /** The unexpired seed snapshot for (provider, url hash, commit), if any. */
  seedSnapshot(
    provider: string,
    urlHash: string,
    commitSha: string,
    now: number,
  ): SeedSnapshotRow | null;
  recordSeedSnapshot(row: SeedSnapshotRow): void;
  expiredSeedSnapshots(now: number, provider?: string): SeedSnapshotRow[];
  /** Every seed snapshot row (of `provider`, when given), oldest first. */
  listSeedSnapshots(provider?: string): SeedSnapshotRow[];
  deleteSeedSnapshot(provider: string, urlHash: string, commitSha: string): void;
  setRetainUntil(key: string, at: number | null): void;
  /** Not-destroyed rows (of `provider`, when given) whose `retain_until` is at or before `now`, oldest first. */
  dueForDestroy(now: number, provider?: string): SandboxRow[];
  /** The stored probe of (provider, version), if any (plan 08 S13). */
  providerProbe(provider: string, version: string): ProviderProbeResult | null;
  /** Store a probe, replacing any earlier one for the same (provider, version). */
  recordProviderProbe(result: ProviderProbeResult): void;
}

/** Thrown by `openInterval` when an interval is already open for the key. */
export class SandboxIntervalOpenError extends Error {
  readonly code = 'SANDBOX_INTERVAL_OPEN';
  constructor(readonly workspaceKey: string) {
    super(`workspace ${workspaceKey} already has an open interval; intervals never overlap`);
    this.name = 'SandboxIntervalOpenError';
  }
}

export function newRow(row: NewSandboxRow): SandboxRow {
  return {
    workspaceKey: row.workspaceKey,
    provider: row.provider,
    providerSandboxId: null,
    state: 'creating',
    snapshotRef: null,
    snapshotMode: null,
    snapshotExpiresAt: null,
    holder: row.holder ?? null,
    holderHeartbeatAt: row.holderHeartbeatAt ?? null,
    region: row.region ?? null,
    template: row.template,
    cpu: row.cpu,
    memoryMb: row.memoryMb,
    createdAt: row.createdAt,
    lastExecAt: null,
    secretEpoch: 0,
    retainUntil: null,
    pinned: false,
  };
}
