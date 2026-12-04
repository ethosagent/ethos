// Snapshot on exec end (plan sandbox-closeout T6, plan 07 O4). A provider whose idle backstop
// TERMINATES the box (Modal) loses everything the box held when it idles out, so after each exec
// ends the manager takes one filesystem snapshot and keeps its ref on the ledger row; the next
// exec finds the box gone, sees the row's ref and restores from it (`SandboxLifecycleManager.ensure`).
//
// A checkpoint is always a filesystem snapshot (`snapshot()` captures files, not processes), so
// plan 07 D8 holds without `chooseSnapshotMode`: a restore from it starts every process fresh and
// resets `secret_epoch` (manager.ts `restore`).
//
// Guarantees, each pinned by `__tests__/checkpoint.test.ts`:
//   - one checkpoint in flight per key; execs ending meanwhile set one dirty flag, so execs
//     ending during one flight add at most one more snapshot (`ExecEndCheckpoints.after`);
//   - a failed snapshot is an event and a log line, never an error for the exec; `after()` never
//     rejects, even when the ledger port throws (test "after() resolves when the port throws");
//   - a snapshot that lands after the box was lost or recreated is dropped, not recorded: `take`
//     re-reads the row and compares state and `providerSandboxId` (tests "a box lost mid-flight",
//     "a box recreated mid-flight");
//   - the ledger is written only through `CheckpointDeps.take`, which the manager owns, and the
//     provider is reached only through that manager callback (single owner kept: this file never
//     names a provider).
// Limitations (nothing removes these; each image expires by the provider's snapshot ttl):
//   - a restore racing an in-flight checkpoint restores from the previous ref;
//   - a lost row's checkpoint image, after a reset, leaks until the provider ttl;
//   - a crash between the snapshot and `record` (or between create and delete) leaks the image.

import type { Logger, SandboxHandle } from '@ethosagent/types';
import { handleOfRow } from './box-spec';
import { errText } from './errors';
import type { SandboxRow, SandboxRowPatch } from './ledger-port';

/** What the manager lends: its ledger and its bound provider calls (never the provider itself). */
export interface CheckpointPort {
  row(key: string): SandboxRow | null;
  snapshot(
    h: SandboxHandle,
    ttlMs: number | null,
  ): Promise<{ snapshotRef: string; expiresAt: number | null }>;
  /** `capabilities.snapshotTtlMs`. */
  ttlMs: number | null;
  record(key: string, patch: SandboxRowPatch): void;
  /** Delete a remote snapshot; false when the provider refused (logged by the manager). */
  drop(ref: string): Promise<boolean>;
  event(key: string, ok: boolean, detail: string | null, t0: number): void;
  clock(): number;
  logger?: Logger;
}

interface Flight {
  dirty: boolean;
  done: Promise<void>;
}

export class ExecEndCheckpoints {
  private readonly flights = new Map<string, Flight>();

  constructor(private readonly port: CheckpointPort) {}

  /**
   * An exec of `key` ended. Resolves once the checkpoint that covers it settled; never rejects
   * (every step of `take` is guarded; test "after() resolves when the port throws"). The manager
   * leaves the key's lane when this settles (a hibernate waits). A flight already running for the
   * key is marked dirty and takes one more snapshot when it finishes.
   */
  after(key: string): Promise<void> {
    const have = this.flights.get(key);
    if (have) {
      have.dirty = true;
      return have.done;
    }
    const flight: Flight = { dirty: false, done: Promise.resolve() };
    flight.done = (async () => {
      do {
        flight.dirty = false;
        try {
          await this.take(key);
        } catch (err) {
          this.port.logger?.warn('sandbox: checkpoint failed', { key, error: errText(err) });
        }
      } while (flight.dirty);
    })().finally(() => {
      this.flights.delete(key);
    });
    this.flights.set(key, flight);
    return flight.done;
  }

  /** Run a port call that may throw; a throw is logged, never propagated. */
  private async guard(key: string, step: string, fn: () => unknown): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      this.port.logger?.warn('sandbox: checkpoint step failed', { key, step, error: errText(err) });
      return false;
    }
  }

  /** One filesystem snapshot of the running box, recorded on its row; then the old ref goes. */
  private async take(key: string): Promise<void> {
    const row = this.port.row(key);
    if (row?.state !== 'running') return;
    const t0 = this.port.clock();
    let ref: string | null = null;
    let recorded = false;
    try {
      const snap = await this.port.snapshot(handleOfRow(row), this.port.ttlMs);
      ref = snap.snapshotRef;
      // The snapshot was slow: the box may have been lost or recreated meanwhile (CAS on the row).
      const now = this.port.row(key);
      if (now?.state !== 'running' || now.providerSandboxId !== row.providerSandboxId) {
        await this.guard(key, 'drop', () => this.port.drop(snap.snapshotRef));
        await this.guard(key, 'event', () => this.port.event(key, false, 'superseded', t0));
        return;
      }
      this.port.record(key, {
        snapshotRef: snap.snapshotRef,
        snapshotMode: 'filesystem',
        snapshotExpiresAt: snap.expiresAt,
      });
      recorded = true;
      this.port.event(key, true, null, t0);
      if (now.snapshotRef && now.snapshotRef !== snap.snapshotRef) {
        const old = now.snapshotRef;
        await this.guard(key, 'drop', () => this.port.drop(old));
      }
    } catch (err) {
      this.port.logger?.warn('sandbox: checkpoint failed', { key, error: errText(err) });
      if (ref !== null && !recorded) {
        const orphan = ref;
        await this.guard(key, 'drop', () => this.port.drop(orphan));
      }
      await this.guard(key, 'event', () => this.port.event(key, false, errText(err), t0));
    }
  }
}
