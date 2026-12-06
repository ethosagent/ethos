// The cross-process lock around a constitution.yaml block write (review: constitution write race).
//
// `writeConstitutionBlock` (extensions/initiative-runner/src/settings-io.ts) queues writers in one
// process and compares the file before it renames; it cannot exclude a writer in ANOTHER process
// (the CLI beside `ethos serve`) landing between its re-read and the rename. This file binds the
// wiring lock primitive (`acquireSentinelLock`, no raw `node:fs` of its own) to that writer.
// Pinned by `__tests__/constitution-write-lock.test.ts`.

import { join } from 'node:path';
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
  return join(`${constitutionPath}.lock`);
}

/** `writeConstitutionBlock` with the file's cross-process lock held across the read-splice-write. */
export function writeConstitutionBlockLocked(
  storage: Storage,
  path: string,
  key: Parameters<typeof writeConstitutionBlock>[2],
  block: object,
  precondition?: (raw: string | null) => boolean,
): Promise<WriteConstitutionBlockResult> {
  return writeConstitutionBlock(storage, path, key, block, precondition, async (fn) => {
    const release = await acquireSentinelLock({
      lockPath: constitutionLockPath(path),
      timeoutMs: WAIT_MS,
      retryMs: 25,
      unreadableStaleMs: UNREADABLE_STALE_MS,
      refusal: (pid) =>
        `Another Ethos process is saving ${path} (${pid === null ? 'pid unknown' : `pid ${pid}`}). ` +
        `Wait for it and save again. If no such process exists, remove ${constitutionLockPath(path)}.`,
    });
    try {
      return await fn();
    } finally {
      release();
    }
  });
}
