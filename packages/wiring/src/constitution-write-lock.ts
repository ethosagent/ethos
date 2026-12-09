// The cross-process lock around a constitution.yaml block write (review: constitution write race).
//
// `writeConstitutionBlock` (extensions/initiative-runner/src/settings-io.ts) queues writers in one
// process and compares the file before it renames; it cannot exclude a writer in ANOTHER process
// (the CLI beside `ethos serve`) landing between its re-read and the rename. This file binds the
// wiring lock primitive (`acquireSentinelLock`, no raw `node:fs` of its own) to that writer.
// Pinned by `__tests__/constitution-write-lock.test.ts`.

import {
  type WriteConstitutionBlockResult,
  writeConstitutionBlock,
} from '@ethosagent/initiative-runner';
import type { Storage } from '@ethosagent/types';
import { acquireSentinelLock } from './backup/sentinel-lock';

/** How long a save waits for another process's write (a few-KB splice) before it fails. */
const WAIT_MS = 5_000;
const UNREADABLE_STALE_MS = 60_000;

export function constitutionLockPath(constitutionPath: string): string {
  return `${constitutionPath}.lock`;
}

/**
 * `writeConstitutionBlock` with the file's cross-process lock held across the read-splice-write.
 * A wait that runs out is NOT thrown: it is `{ ok: false, busy: true, error }`, which both web
 * surfaces map to the retryable 503 `DB_BUSY` (`MissionsService.settingsSave`,
 * `InitiativesService.constitutionSave`; pinned by `constitution-write-lock.test.ts` "a held lock"
 * and the `busy` cases in `missions-rpc-settings.test.ts` / `initiatives-rpc.test.ts`). Any other failure
 * (an unreadable lock directory, a disk error) still throws.
 */
export async function writeConstitutionBlockLocked(
  storage: Storage,
  path: string,
  key: Parameters<typeof writeConstitutionBlock>[2],
  block: object,
  precondition?: (raw: string | null) => boolean,
  waitMs: number = WAIT_MS,
): Promise<WriteConstitutionBlockResult> {
  // `acquireSentinelLock` calls `refusal` immediately before it throws the timeout, so this is
  // how the timeout is told apart from an fs error.
  let timedOut: string | null = null;
  try {
    return await writeConstitutionBlock(storage, path, key, block, precondition, async (fn) => {
      const release = await acquireSentinelLock({
        lockPath: constitutionLockPath(path),
        timeoutMs: waitMs,
        retryMs: 25,
        unreadableStaleMs: UNREADABLE_STALE_MS,
        refusal: (pid) => {
          timedOut =
            `Another Ethos process is saving ${path} (${pid === null ? 'pid unknown' : `pid ${pid}`}). ` +
            `Wait for it and save again. If no such process exists, remove ${constitutionLockPath(path)}.`;
          return timedOut;
        },
      });
      try {
        return await fn();
      } finally {
        release();
      }
    });
  } catch (err) {
    if (timedOut !== null) return { ok: false, busy: true, error: timedOut };
    throw err;
  }
}
