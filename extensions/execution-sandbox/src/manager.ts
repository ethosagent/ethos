// SandboxLifecycleManager (plan 07 D11, plan 08 S4): the single owner of a provider's lifecycle
// calls (`create`, `hibernate`, `restore`, `destroy`, `snapshot`, `deleteSnapshot`) and the only
// writer of the ledger. The backend, the reapers, the goal port, the seeder and the CLI ask it.
// Pinned by `__tests__/single-owner.test.ts`.
//
// Per workspace key, lifecycle steps run on one promise chain, so a create,
// a restore and a hibernate never interleave; execs are counted in flight
// and a hibernate drains them first. A goal key whose box is gone becomes
// `lost` (`workspace_lost`) and is never recreated empty; other keys are
// recreated and the next tool result says so.

import type { ComputeUsage } from '@ethosagent/pricing';
import {
  type EgressPlan,
  type ExecChunk,
  type Logger,
  type ProviderExecOpts,
  type SandboxCapabilities,
  type SandboxHandle,
  type SandboxProvider,
  SandboxProviderError,
  type SandboxSpec,
  workloadKindOf,
} from '@ethosagent/types';
import {
  ActivityFeed,
  type ActivityReader,
  type ActivityRecorder,
  type SandboxActivityEntry,
} from './activity-feed';
import { boxSpec, handleOfRow, type ManagerSpec } from './box-spec';
import { ExecEndCheckpoints } from './checkpoint';
import { intervalsCostUsd, activeSeconds as sumActive } from './cost';
import {
  errText,
  isProviderError,
  SandboxBudgetError,
  SandboxHolderError,
  SandboxWorkspaceLostError,
} from './errors';
import { collectExec } from './exec-stream';
import { hibernateKeys } from './hibernate-all';
import { KeyLanes } from './key-lanes';
import {
  ALL_SANDBOX_STATES,
  type SandboxLedgerPort,
  type SandboxRow,
  type SandboxState,
  type SeedSnapshotRow,
} from './ledger-port';
import { claimCreatingRow } from './lifecycle-rows';
import { readBox, type SandboxReadBox } from './read-lease';
import {
  FILESYSTEM_RESTORE_NOTE,
  RECREATED_LOST_NOTE,
  RECREATED_NO_HIBERNATE_NOTE,
} from './restore-note';
import type { SeedEngine, SeedPrep } from './seed';
import { chooseSnapshotMode } from './snapshot-mode';

export interface SandboxManagerOptions {
  provider: SandboxProvider;
  ledger: SandboxLedgerPort;
  /** What every new box is created with (from `execution.sandbox.*`). */
  spec: ManagerSpec;
  /** Holder for keys no goal lease owns: `process:<pid>:<bootId>`. */
  processHolder: string;
  clock?: () => number;
  logger?: Logger;
  /** A holder whose heartbeat is older than this may be superseded. Default 90 s. */
  holderStaleMs?: number;
  /** Fired once when a workspace becomes `lost` (the `workspace_lost` metric). */
  onLost?: (key: string, reason: string) => void;
  /** Recreate an empty box for a lost key? Default: `session:` and `job:` only (Task 1.4). */
  allowRecreateAfterLost?: (key: string) => boolean;
  /** `retain_until` after an exec ends at `at` (S10: `session:`/`job:`); null leaves it. */
  retainAfterExec?: (key: string, at: number) => number | null;
  /** `execution.sandbox.maxCostUsd` (plan 08 S12). */
  maxCostUsd?: number;
  /** Live policy keys (S15), read on every use; each field overrides its static twin. */
  policy?: () => { maxCostUsd?: number; backstopIdleMs?: number };
  /** USD for one interval; defaults to `estimateComputeCost` (@ethosagent/pricing). */
  price?: (provider: string, usage: ComputeUsage) => number;
  hibernateConcurrency?: number;
  seed?: SeedEngine;
  /** The runtime's one activity feed (compose-sandbox.ts builds it); default a private one. */
  activity?: ActivityFeed;
  /** Snapshot after each exec ends (checkpoint.ts); compose-sandbox.ts decides, from the caps. */
  checkpointOnExecEnd?: boolean;
}

export interface SandboxExecContext {
  /** The goal run lease, when a goal owns this workspace. */
  holder?: string;
  /** This exec carries bound secrets: flips `secret_epoch` (plan 07 D8). */
  secretBearing?: boolean;
  /** The egress plan of this exec's personality; a box it creates or restores gets it (D15). */
  egress?: EgressPlan;
}

const LIVE: readonly SandboxState[] = ALL_SANDBOX_STATES.filter((st) => st !== 'destroyed');

export class SandboxLifecycleManager {
  readonly capabilities: SandboxCapabilities;
  private readonly provider: SandboxProvider;
  private readonly ledger: SandboxLedgerPort;
  private readonly clock: () => number;
  private readonly staleMs: number;
  private readonly lanes = new KeyLanes();
  private readonly verified = new Set<string>();
  private readonly notes = new Map<string, string>();
  private readonly held = new Map<string, string>();
  private readonly egress = new Map<string, EgressPlan>();
  private readonly feed: ActivityFeed;
  private readonly checkpoints: ExecEndCheckpoints | null;
  private steps = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: SandboxManagerOptions) {
    this.provider = opts.provider;
    this.ledger = opts.ledger;
    this.capabilities = opts.provider.capabilities;
    this.clock = opts.clock ?? Date.now;
    this.staleMs = opts.holderStaleMs ?? 90_000;
    this.feed = opts.activity ?? new ActivityFeed({ clock: this.clock });
    const snapshot = this.provider.snapshot?.bind(this.provider);
    this.checkpoints =
      opts.checkpointOnExecEnd && snapshot
        ? new ExecEndCheckpoints({
            snapshot,
            row: (key) => this.ledger.getByKey(key),
            ttlMs: this.capabilities.snapshotTtlMs,
            record: (key, patch) => this.ledger.patch(key, patch),
            drop: (ref) => this.dropSnapshot(ref),
            event: (key, ok, detail, t0) => this.event(key, 'checkpoint', ok, detail, t0),
            clock: this.clock,
            logger: opts.logger,
          })
        : null;
  }

  get providerName(): string {
    return this.capabilities.provider;
  }

  /** True when the egress plan every box gets is enforced (for `attest()`). */
  get egressControlled(): boolean {
    const e = this.opts.spec.egress;
    return e.honoured && e.mode !== 'open';
  }

  isAvailable(): Promise<boolean> {
    return this.provider.isAvailable();
  }

  /** This provider's row for the key; another provider's row reads as null. */
  row(key: string): SandboxRow | null {
    const r = this.ledger.getByKey(key);
    return r?.provider === this.providerName ? r : null;
  }

  /** This provider's rows only: one ledger can serve several providers. */
  rows(states: readonly SandboxState[] = LIVE): SandboxRow[] {
    return this.ledger.listByState(states, this.providerName);
  }

  /** True while a create, restore, hibernate or destroy is in flight (the busy source). */
  transitioning(): boolean {
    return this.steps > 0;
  }

  inFlightCount(key: string): number {
    return this.lanes.count(key);
  }

  /** The feed (activity-feed.ts); shared by every manager of one runtime. */
  get activity(): ActivityReader {
    return this.feed;
  }

  /** For the backend's exec events only (single-owner.test.ts "activity recorder"). */
  get activityRecorder(): ActivityRecorder {
    return this.feed;
  }

  /**
   * A read against the key's box (inspect.ts). One lane step restores a `hibernated` row only
   * with `wake`, then enters the lease: the read is in flight like an exec, so a hibernate or
   * destroy waits for it; it never creates, writes `lastExecAt` or waits for another exec. A
   * `goal:` key this lease woke is hibernated again after (a failure is logged, never thrown).
   */
  async withReadLease<T>(
    key: string,
    fn: (lease: SandboxReadBox) => Promise<T>,
    opts: { wake?: boolean } = {},
  ): Promise<T> {
    let woke = false;
    const row = await this.step(key, async () => {
      if (opts.wake && this.row(key)?.state === 'hibernated') {
        await this.ensure(key, this.opts.processHolder);
        woke = true;
      }
      this.lanes.enter(key);
      return this.row(key);
    });
    try {
      return await fn(readBox(this.provider, row));
    } finally {
      this.lanes.leave(key);
      if (woke && workloadKindOf(key) === 'goals') {
        await this.hibernate(key, 'inspect').catch((err: unknown) => {
          this.opts.logger?.warn('sandbox: re-hibernate after inspect failed', {
            key,
            error: String(err),
          });
        });
      }
    }
  }

  /** Heartbeat every held key every 30 s (unref'd). */
  start(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => this.heartbeatAll(), 30_000);
    this.heartbeatTimer.unref?.();
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  heartbeatAll(): void {
    for (const key of this.ledger.heartbeatMany([...this.held], this.clock()))
      this.held.delete(key);
  }

  // Running

  /** Create, restore or reuse the key's box; the result is running. */
  ensureRunning(key: string, holder?: string): Promise<SandboxHandle> {
    return this.step(key, () => this.ensure(key, holder ?? this.opts.processHolder));
  }

  /**
   * Run one command in the key's box. Refusals (stdin, the cost cap) happen
   * before any provider call. `note` is the one-line restore/recreate note
   * owed to this tool result, if any.
   */
  async exec(
    key: string,
    cmd: string,
    o: ProviderExecOpts,
    ctx: SandboxExecContext = {},
  ): Promise<{ note: string | undefined; chunks: AsyncIterable<ExecChunk> }> {
    if (o.stdin !== undefined && !this.capabilities.stdin) {
      throw new SandboxProviderError(
        'unsupported',
        false,
        `sandbox provider ${this.providerName} does not accept stdin`,
      );
    }
    const cap = this.policy.maxCostUsd;
    if (cap !== undefined) {
      const spent = this.workspaceCostUsd(key);
      if (spent > cap) {
        if (this.lanes.count(key) === 0) {
          await this.hibernate(key, 'budget', ctx.holder);
        } else {
          // An exec is in flight (a long ACP relay exec): `hibernate` drains it, and it may be
          // waiting on THIS exec's write, so awaiting here would deadlock. Refuse now; the
          // hibernate runs, unawaited, once the lane drains. Pinned by manager-budget-inflight.test.ts.
          this.requestBudgetHibernate(key, ctx.holder);
        }
        throw new SandboxBudgetError(key, cap, spent);
      }
    }
    const holder = ctx.holder ?? this.opts.processHolder;
    if (ctx.egress) this.egress.set(key, ctx.egress);
    const handle = await this.step(key, async () => {
      const h = await this.ensure(key, holder);
      this.lanes.enter(key);
      return h;
    });
    // `lastExecAt` is written once, when the exec ends (below); in flight, the lane count is the activity.
    if (ctx.secretBearing) this.ledger.patch(key, { secretEpoch: 1 });
    const note = this.notes.get(key);
    this.notes.delete(key);
    if (this.provider.touch) {
      await this.provider.touch(handle, this.policy.backstopIdleMs).catch((err: unknown) => {
        this.opts.logger?.warn('sandbox: touch failed', { key, error: String(err) });
      });
    }
    const self = this;
    async function* chunks(): AsyncGenerator<ExecChunk> {
      let yielded = false;
      try {
        for await (const c of self.provider.exec(handle, cmd, o)) {
          yielded = true;
          yield c;
        }
      } catch (err) {
        if (!yielded && isProviderError(err, 'not_found')) {
          self.markLost(key, 'not_found');
          if (!self.mayRecreate(key)) throw new SandboxWorkspaceLostError(key, 'not_found');
        }
        throw err;
      } finally {
        const at = self.clock();
        self.ledger.patch(key, { lastExecAt: at });
        const until = self.opts.retainAfterExec?.(key, at);
        if (until !== null && until !== undefined) self.ledger.setRetainUntil(key, until);
        if (self.checkpoints) {
          self.verified.delete(key); // the box may idle out before the next exec
          void self.checkpoints.after(key).finally(() => self.lanes.leave(key));
        } else self.lanes.leave(key);
      }
    }
    return { note, chunks: chunks() };
  }

  // Hibernate / destroy

  /**
   * Hibernate a running box after draining its in-flight execs. False (and no
   * provider call) when it is not running, the provider cannot hibernate, or
   * `holder` no longer holds it; false after a refused pause, which is retried
   * on the next sweep. A park releases the holder, so a restarted process can claim it.
   */
  hibernate(key: string, reason: string, holder?: string): Promise<boolean> {
    return this.step(key, () => this.doHibernate(key, reason, holder));
  }

  /** Keys with an unawaited budget hibernate queued, so repeated refused execs queue one. */
  private readonly budgetHibernating = new Set<string>();

  private requestBudgetHibernate(key: string, holder?: string): void {
    if (this.budgetHibernating.has(key)) return;
    this.budgetHibernating.add(key);
    this.hibernate(key, 'budget', holder)
      .catch((err: unknown) => {
        this.opts.logger?.warn('sandbox: budget hibernate failed', { key, error: errText(err) });
      })
      .finally(() => this.budgetHibernating.delete(key));
  }

  /** Hibernate every running key this process holds, 4 at a time, within `budgetMs`. */
  async hibernateAll(
    reason: string,
    budgetMs = 60_000,
  ): Promise<{ hibernated: string[]; pending: string[] }> {
    if (this.capabilities.hibernate === 'none') return { hibernated: [], pending: [] };
    const keys = this.rows(['running'])
      .filter((r) => r.holder === this.opts.processHolder || this.held.has(r.workspaceKey))
      .map((r) => r.workspaceKey);
    return hibernateKeys(keys, (key) => this.hibernate(key, reason), {
      concurrency: this.opts.hibernateConcurrency ?? 4,
      budgetMs,
      onPending: (key) =>
        this.opts.logger?.warn('sandbox: hibernate did not finish within budget', { key, reason }),
    });
  }

  /** Destroy the key's box (idempotent). Only retention, the orphan reaper and the CLI call this. */
  destroy(key: string, reason: string, holder?: string): Promise<boolean> {
    return this.step(key, () => this.doDestroy(key, reason, holder));
  }

  /** End-of-work for an eval case or a job: destroy now, or park. */
  release(key: string, mode: 'destroy' | 'hibernate', holder?: string): Promise<boolean> {
    return mode === 'destroy'
      ? this.destroy(key, 'release', holder)
      : this.hibernate(key, 'release', holder);
  }

  /** Mark a key `lost` (its box is gone). Fires `onLost` once. */
  markLost(key: string, reason: string): void {
    const now = this.clock();
    const moved = this.ledger.transition(
      key,
      undefined,
      LIVE.filter((s) => s !== 'lost'),
      'lost',
    );
    this.verified.delete(key);
    if (!moved) return;
    this.ledger.closeInterval(key, now);
    this.event(key, 'lost', false, reason, undefined, { kind: 'lost', reason });
    this.opts.onLost?.(key, reason);
  }

  /** The latest of the last exec, the current interval's start and creation. */
  lastActivityAt(key: string): number | null {
    const row = this.row(key);
    if (!row) return null;
    return Math.max(row.lastExecAt ?? 0, this.ledger.openIntervalStart(key) ?? 0, row.createdAt);
  }

  /** True when the row's holder has not heartbeated within the stale window. */
  holderStale(row: SandboxRow, now: number = this.clock()): boolean {
    return row.holderHeartbeatAt === null || row.holderHeartbeatAt <= now - this.staleMs;
  }

  /** The ledger row (if any, not destroyed) that owns a remote box. */
  ownerOf(providerSandboxId: string): SandboxRow | null {
    return this.ledger.findByProviderId(this.providerName, providerSandboxId);
  }

  dueForDestroy(now: number = this.clock()): SandboxRow[] {
    return this.ledger.dueForDestroy(now, this.providerName);
  }

  expiredSeedSnapshots(now: number = this.clock()): SeedSnapshotRow[] {
    return this.ledger.expiredSeedSnapshots(now, this.providerName);
  }

  setRetainUntil(key: string, at: number | null): void {
    this.ledger.setRetainUntil(key, at);
  }

  setPinned(key: string, pinned: boolean): void {
    this.ledger.patch(key, { pinned });
  }

  // Reaper support (every provider call still goes through this class)

  /** Boxes this deployment owns on the provider side. */
  listRemote(): ReturnType<SandboxProvider['list']> {
    return this.provider.list({ 'ethos.deployment': this.ledger.deploymentId() });
  }

  /** Destroy a remote box that has no ledger row (an orphan). */
  async destroyRemote(handle: SandboxHandle, reason: string): Promise<void> {
    const t0 = this.clock();
    await this.provider.destroy(handle);
    this.event(`orphan:${handle.providerId}`, 'destroy', true, reason, t0);
  }

  /** Forget an expired seed snapshot: delete the remote image (when the provider can), then the row. */
  async forgetSeedSnapshot(row: SeedSnapshotRow): Promise<void> {
    if (!(await this.dropSnapshot(row.snapshotRef))) return;
    this.ledger.deleteSeedSnapshot(row.provider, row.urlHash, row.commitSha);
  }

  activeSeconds(key: string): number {
    return sumActive(this.ledger.intervals(key), this.clock());
  }

  /** Compute spend on this workspace so far, every interval priced at its own shape. */
  workspaceCostUsd(key: string): number {
    return intervalsCostUsd(
      this.ledger.intervals(key),
      this.clock(),
      this.providerName,
      this.opts.price,
    );
  }

  // Internals

  private async step<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.steps++;
    try {
      return await this.lanes.serial(key, fn);
    } finally {
      this.steps--;
    }
  }

  /** The live policy (S15) over its static twins, read on every use. */
  private get policy(): { maxCostUsd?: number; backstopIdleMs: number } {
    const live = this.opts.policy?.() ?? {};
    const maxCostUsd = live.maxCostUsd ?? this.opts.maxCostUsd;
    const backstopIdleMs = live.backstopIdleMs ?? this.opts.spec.backstopIdleMs;
    return maxCostUsd !== undefined ? { maxCostUsd, backstopIdleMs } : { backstopIdleMs };
  }

  /** Delete a remote snapshot; false (logged) when refused; true when the provider has no method. */
  private async dropSnapshot(ref: string): Promise<boolean> {
    try {
      await this.provider.deleteSnapshot?.(ref);
      return true;
    } catch (err) {
      this.opts.logger?.warn('sandbox: snapshot delete failed', { ref, error: errText(err) });
      return false;
    }
  }

  /** The key's row, refused when another provider's manager owns it. */
  private mine(key: string): SandboxRow | null {
    const row = this.ledger.getByKey(key);
    if (row && row.provider !== this.providerName) {
      const why = `workspace ${key} belongs to provider ${row.provider}, not ${this.providerName}`;
      throw new SandboxProviderError('unsupported', false, why);
    }
    return row;
  }

  private mayRecreate(key: string): boolean {
    const kind = workloadKindOf(key);
    return this.opts.allowRecreateAfterLost?.(key) ?? (kind !== 'goals' && kind !== 'evals');
  }

  /** One ledger event; `entry`, when given, is what the activity feed records for it. */
  private event(
    key: string,
    kind: string,
    ok: boolean,
    detail: string | null,
    t0?: number,
    entry?: SandboxActivityEntry,
  ): void {
    const now = this.clock();
    this.ledger.recordEvent({
      workspaceKey: key,
      kind,
      durationMs: t0 === undefined ? null : now - t0,
      ok,
      detail,
      createdAt: now,
    });
    if (entry) this.feed.lifecycle(key, entry);
  }

  private specFor(key: string, fromSnapshot?: string): SandboxSpec {
    return boxSpec(key, {
      ...this.opts.spec,
      deploymentId: this.ledger.deploymentId(),
      egress: this.egress.get(key) ?? this.opts.spec.egress,
      backstopIdleMs: this.policy.backstopIdleMs,
      ...(fromSnapshot !== undefined ? { fromSnapshot } : {}),
    });
  }

  private async ensure(key: string, holder: string): Promise<SandboxHandle> {
    const now = this.clock();
    const row = this.mine(key);
    if (!row) return this.create(key, holder, false);
    // Already ours, verified and running: the claim would only refresh the heartbeat, which the timer does.
    const ours = row.holder === holder && this.held.get(key) === holder;
    if (ours && row.state === 'running' && this.verified.has(key)) return handleOfRow(row);
    if (!this.ledger.claim(key, holder, this.staleMs, now))
      throw new SandboxHolderError(key, holder);
    this.held.set(key, holder);

    switch (row.state) {
      case 'running': {
        if (this.verified.has(key)) return handleOfRow(row);
        const remote = row.providerSandboxId
          ? await this.provider.status(handleOfRow(row))
          : 'gone';
        if (remote === 'running') {
          this.verified.add(key);
          return handleOfRow(row);
        }
        if (remote === 'hibernated') {
          this.ledger.transition(key, holder, ['running'], 'hibernated');
          this.ledger.closeInterval(key, now);
          return this.restore(key, holder);
        }
        return this.lostThenMaybeRecreate(key, holder, 'gone');
      }
      case 'hibernated':
        return this.restore(key, holder);
      case 'creating':
      case 'restoring':
      case 'hibernating': {
        // A step a crashed process left half-done: ask the provider where the box is.
        const remote = row.providerSandboxId
          ? await this.provider.status(handleOfRow(row))
          : 'gone';
        if (remote === 'gone') return this.lostThenMaybeRecreate(key, holder, 'gone');
        this.ledger.transition(key, holder, [row.state], remote);
        return remote === 'running' ? handleOfRow(row) : this.restore(key, holder);
      }
      case 'lost':
        if (!this.mayRecreate(key)) throw new SandboxWorkspaceLostError(key, 'lost');
        return this.recreateAfterLost(key, holder);
      case 'destroying':
        return this.lostThenMaybeRecreate(key, holder, 'destroying');
      case 'destroyed':
      case 'error':
        return this.create(key, holder, true);
    }
  }

  private async lostThenMaybeRecreate(
    key: string,
    holder: string,
    reason: string,
  ): Promise<SandboxHandle> {
    this.markLost(key, reason);
    if (!this.mayRecreate(key)) throw new SandboxWorkspaceLostError(key, reason);
    return this.recreateAfterLost(key, holder);
  }

  private async recreateAfterLost(key: string, holder: string): Promise<SandboxHandle> {
    const handle = await this.create(key, holder, true);
    this.notes.set(
      key,
      this.capabilities.hibernate === 'none' ? RECREATED_NO_HIBERNATE_NOTE : RECREATED_LOST_NOTE,
    );
    return handle;
  }

  private async create(key: string, holder: string, reset: boolean): Promise<SandboxHandle> {
    const s = this.opts.spec;
    const claim = { key, provider: this.providerName, holder, now: this.clock(), reset };
    if (!claimCreatingRow(this.ledger, claim, s)) throw new SandboxHolderError(key, holder);
    this.held.set(key, holder);

    let prep: SeedPrep | undefined;
    if (this.opts.seed) {
      prep = await this.opts.seed.prepare({
        capabilities: this.capabilities,
        lookup: (urlHash, commit) =>
          this.ledger.seedSnapshot(this.providerName, urlHash, commit, this.clock()),
      });
    }

    const t0 = this.clock();
    const handle = await this.attempt(key, t0, async () => {
      try {
        return await this.provider.create(this.specFor(key, prep?.fromSnapshot));
      } catch (err) {
        const gone = isProviderError(err, 'not_found', 'snapshot_expired');
        if (prep?.fromSnapshot === undefined || !gone) throw err;
        // The seed snapshot is gone: forget it and clone instead.
        if (prep.commit)
          this.ledger.deleteSeedSnapshot(this.providerName, prep.urlHash, prep.commit);
        prep = { commit: prep.commit, urlHash: prep.urlHash, token: prep.token };
        return await this.provider.create(this.specFor(key));
      }
    });

    this.ledger.transition(key, undefined, ['creating'], 'running', {
      providerSandboxId: handle.providerId,
      region: handle.region ?? s.region ?? null,
    });
    this.ledger.openInterval(key, this.clock(), 'create', s.cpu, s.memoryMb);
    this.event(key, 'create', true, null, t0, { kind: 'created' });
    this.verified.add(key);

    if (this.opts.seed && prep) await this.runSeed(key, handle, prep);
    return handle;
  }

  /** The provider create plus the region check; any failure moves the row to `error`, once. */
  private async attempt(
    key: string,
    t0: number,
    create: () => Promise<SandboxHandle>,
  ): Promise<SandboxHandle> {
    const region = this.opts.spec.region;
    try {
      const handle = await create();
      if (region === undefined || handle.region === undefined || handle.region === region) {
        return handle;
      }
      await this.provider.destroy(handle);
      const why = `sandbox provider ${this.providerName} created the box in ${handle.region}, not ${region}`;
      throw new SandboxProviderError('region', false, why);
    } catch (err) {
      this.ledger.transition(key, undefined, ['creating'], 'error');
      this.event(key, 'create', false, errText(err), t0);
      throw err;
    }
  }

  private async runSeed(key: string, handle: SandboxHandle, prep: SeedPrep): Promise<void> {
    const seed = this.opts.seed;
    if (!seed) return;
    const snapshot = this.provider.snapshot?.bind(this.provider);
    try {
      await seed.apply({
        prep,
        provider: this.providerName,
        capabilities: this.capabilities,
        exec: (cmd, env) => collectExec(this.provider.exec(handle, cmd, { env })),
        ...(snapshot && this.capabilities.snapshot
          ? { capture: (ttl: number | null) => snapshot(handle, ttl) }
          : {}),
        record: (row) => this.ledger.recordSeedSnapshot(row),
        event: (kind, ok, detail) =>
          this.event(key, kind, ok, detail, undefined, { kind: 'seed', step: kind, ok }),
        now: this.clock,
      });
    } catch (err) {
      // An unseeded box is not the workspace the operator configured: remove it.
      await this.provider.destroy(handle);
      this.ledger.transition(key, undefined, ['running'], 'error');
      this.ledger.closeInterval(key, this.clock());
      this.verified.delete(key);
      throw err;
    }
  }

  private async restore(key: string, holder: string): Promise<SandboxHandle> {
    const row = this.mine(key);
    if (!row) throw new SandboxWorkspaceLostError(key, 'no ledger row');
    const now = this.clock();
    if (row.snapshotExpiresAt !== null && row.snapshotExpiresAt <= now) {
      return this.lostThenMaybeRecreate(key, holder, 'snapshot_expired');
    }
    if (!this.ledger.transition(key, holder, ['hibernated'], 'restoring')) {
      throw new SandboxHolderError(key, holder);
    }
    const t0 = this.clock();
    let res: Awaited<ReturnType<SandboxProvider['restore']>>;
    try {
      res = await this.provider.restore(handleOfRow(row), this.specFor(key));
    } catch (err) {
      if (isProviderError(err, 'not_found', 'snapshot_expired')) {
        this.event(key, 'restore', false, err.code, t0);
        return this.lostThenMaybeRecreate(key, holder, err.code);
      }
      this.ledger.transition(key, holder, ['restoring'], 'hibernated');
      this.event(key, 'restore', false, errText(err), t0);
      throw err;
    }
    const fromFilesystem = row.snapshotMode === 'filesystem' || !res.processesPreserved;
    this.ledger.transition(key, holder, ['restoring'], 'running', {
      providerSandboxId: res.handle.providerId,
      snapshotRef: res.handle.snapshotRef ?? null,
      // A filesystem restore starts every process fresh: no secret is in memory.
      ...(fromFilesystem ? { secretEpoch: 0 } : {}),
    });
    this.ledger.openInterval(key, this.clock(), 'restore', row.cpu, row.memoryMb);
    const mode = fromFilesystem ? 'filesystem' : 'memory';
    this.event(key, 'restore', true, mode, t0, { kind: 'restored', mode });
    if (row.snapshotMode === 'memory' && !res.processesPreserved) {
      this.event(key, 'downgrade', false, 'restore:processes-lost');
    }
    this.verified.add(key);
    if (fromFilesystem) this.notes.set(key, FILESYSTEM_RESTORE_NOTE);
    return res.handle;
  }

  private async doHibernate(key: string, reason: string, holder?: string): Promise<boolean> {
    let row = this.mine(key);
    if (row?.state !== 'running') return false;
    if (holder !== undefined && row.holder !== holder) return false;
    await this.lanes.drained(key);
    row = this.ledger.getByKey(key);
    if (row?.state !== 'running') return false;
    const mode = chooseSnapshotMode({
      hibernate: this.capabilities.hibernate,
      secretEpoch: row.secretEpoch,
    });
    if (mode === null) return false;
    const cas = holder ?? row.holder ?? undefined;
    if (!this.ledger.transition(key, cas, ['running'], 'hibernating')) return false;
    const t0 = this.clock();
    try {
      const res = await this.provider.hibernate(handleOfRow(row), mode);
      // Never record more than was asked for: a filesystem request is filesystem.
      const performed = mode === 'filesystem' ? 'filesystem' : res.performed;
      const ttl = this.capabilities.snapshotTtlMs;
      this.ledger.transition(key, undefined, ['hibernating'], 'hibernated', {
        holder: null,
        holderHeartbeatAt: null,
        snapshotMode: performed,
        providerSandboxId: res.handle.providerId,
        snapshotRef: res.handle.snapshotRef ?? null,
        snapshotExpiresAt: ttl === null ? null : this.clock() + ttl,
      });
      this.ledger.closeInterval(key, this.clock());
      const old = row.snapshotRef; // a checkpoint this hibernate replaced is garbage now
      if (old && old !== res.handle.snapshotRef) await this.dropSnapshot(old);
      this.event(key, 'hibernate', true, `${reason}:${performed}`, t0, {
        kind: 'hibernated',
        performed,
        reason,
      });
      // A silent downgrade (Task 1.6 metric): the provider kept less than was asked for.
      if (performed !== mode)
        this.event(key, 'downgrade', false, `hibernate:${mode}->${performed}`);
      this.verified.delete(key);
      this.held.delete(key);
      return true;
    } catch (err) {
      if (isProviderError(err, 'not_found')) {
        this.event(key, 'hibernate', false, 'not_found', t0);
        this.markLost(key, 'not_found');
        return false;
      }
      this.ledger.transition(key, undefined, ['hibernating'], 'running');
      const detail = err instanceof SandboxProviderError ? err.code : String(err);
      this.event(key, 'hibernate', false, detail, t0);
      this.opts.logger?.warn('sandbox: hibernate refused; retried on the next sweep', {
        key,
        reason,
        detail,
      });
      return false;
    }
  }

  private async doDestroy(key: string, reason: string, holder?: string): Promise<boolean> {
    const row = this.mine(key);
    if (!row || row.state === 'destroyed') return true;
    await this.lanes.drained(key);
    if (!this.ledger.transition(key, holder, LIVE, 'destroying')) return false;
    const t0 = this.clock();
    try {
      if (row.providerSandboxId) await this.provider.destroy(handleOfRow(row));
    } catch (err) {
      this.ledger.transition(key, undefined, ['destroying'], 'error');
      this.event(key, 'destroy', false, errText(err), t0);
      return false;
    }
    this.ledger.transition(key, undefined, ['destroying'], 'destroyed', { retainUntil: null });
    this.ledger.closeInterval(key, this.clock());
    this.event(key, 'destroy', true, reason, t0, { kind: 'destroyed', reason });
    this.verified.delete(key);
    this.held.delete(key);
    this.notes.delete(key);
    return true;
  }
}
