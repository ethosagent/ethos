// The cross-process lock around the goal evidence store (plan 03-verifier-first-goals, task D2's carry).
//
// `EvidenceStore` excludes `prune` from in-flight puts with an in-process gate only. Two processes on one
// state dir (the CLI's `ethos goals evidence prune`, a gateway, a web server) each have their own gate, so a
// prune in one could delete a blob a put in the other had just decided to reuse. `LockedEvidenceStore`
// takes ONE advisory sentinel lock, `<dataDir>/goals/.evidence.lock`, around prune AND every put, so across
// processes the two never overlap, and a FIFO queue keeps the lock from being re-entered inside a process
// (the sentinel is not re-entrant). Puts therefore serialize inside a process too: evidence writes are a
// handful per check, so correctness is bought at no visible cost.
//
// The lock is the existing `acquireSentinelLock` (the helper `acquireBackupLock`, `acquireGatewayLock` and
// `acquireAmendmentLock` share): its stale rule, its `wx` arbitration and its limits apply as documented
// there (one machine, a filesystem with reliable exclusive create).
//
// Enforcers (rule 12): "a put and a prune never overlap" is pinned by
// __tests__/goal-evidence-lock.test.ts ("a prune holds the lock a put waits for", "two stores on one
// root exclude each other"); "the lock is released when the guarded call throws" by the same file.
// Limitation: the lock is advisory, so a process running a build without it is not excluded.

import { join } from 'node:path';
import { FsContentStore } from '@ethosagent/cas-fs';
import type { SQLiteGoalStore } from '@ethosagent/goal-store';
import { EvidenceStore, type EvidenceStoreDeps, terminalGoals } from '@ethosagent/goal-verifier';
import type { Storage } from '@ethosagent/types';
import { acquireSentinelLock } from './backup/sentinel-lock';

const LOCK_WAIT_MS = 120_000;
const LOCK_RETRY_MS = 25;
const UNREADABLE_STALE_MS = 60_000;

export function goalEvidenceLockPath(dataDir: string): string {
  return join(dataDir, 'goals', '.evidence.lock');
}

export class LockedEvidenceStore extends EvidenceStore {
  private tail: Promise<void> = Promise.resolve();

  constructor(
    deps: EvidenceStoreDeps,
    private readonly lock: { path: string; waitMs?: number },
  ) {
    super(deps);
  }

  /** `fn` under the in-process queue and the cross-process sentinel; released whatever `fn` does. */
  private async guarded<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let done = () => {};
    this.tail = new Promise<void>((r) => {
      done = r;
    });
    await prev;
    try {
      const waitMs = this.lock.waitMs ?? LOCK_WAIT_MS;
      const release = await acquireSentinelLock({
        lockPath: this.lock.path,
        timeoutMs: waitMs,
        retryMs: LOCK_RETRY_MS,
        unreadableStaleMs: UNREADABLE_STALE_MS,
        refusal: (pid) =>
          `goal evidence: ${this.lock.path} is still held${pid === null ? '' : ` by process ${pid}`} after ${waitMs}ms. ` +
          (pid === null
            ? 'If no Ethos process is running, delete that file.'
            : `Only once process ${pid} is confirmed gone (\`ps -p ${pid}\`), delete it.`),
      });
      try {
        return await fn();
      } finally {
        release();
      }
    } finally {
      done();
    }
  }

  override put(i: Parameters<EvidenceStore['put']>[0]): ReturnType<EvidenceStore['put']> {
    return this.guarded(() => super.put(i));
  }

  override putLockedFile(
    i: Parameters<EvidenceStore['putLockedFile']>[0],
  ): ReturnType<EvidenceStore['putLockedFile']> {
    return this.guarded(() => super.putLockedFile(i));
  }

  override prune(i: Parameters<EvidenceStore['prune']>[0]): ReturnType<EvidenceStore['prune']> {
    return this.guarded(() => super.prune(i));
  }
}

/**
 * The ONE construction of the goal evidence store: bytes under `<dataDir>/goals/evidence` through the
 * compose-time Storage, rows in the goal store, behind the cross-process lock. The full verifier composition
 * and the history face (mode off) both build it here, so they cannot disagree on the CAS root. Pinned by
 * __tests__/goal-history.test.ts "reads evidence written under goals/evidence".
 */
export function createLockedEvidenceStore(i: {
  dataDir: string;
  storage: Storage;
  goalStore: SQLiteGoalStore;
  waitMs?: number;
}): LockedEvidenceStore {
  return new LockedEvidenceStore(
    {
      cas: new FsContentStore(join(i.dataDir, 'goals', 'evidence'), i.storage),
      rows: i.goalStore,
      allGoalIds: () => i.goalStore.list().map((g) => g.id),
      terminalGoalIds: () => terminalGoals(i.goalStore.list()).map((g) => g.id),
    },
    {
      path: goalEvidenceLockPath(i.dataDir),
      ...(i.waitMs !== undefined ? { waitMs: i.waitMs } : {}),
    },
  );
}
