// `ethos harness gc` (plan 05 Task G3): delete variant blobs no archived variant names.
//
// Single owner: `collectBlobs` below is the ONLY deleter of variant blobs, and `VariantBlobs`
// (extensions/harness-evolution/src/blobs.ts) is the only writer. A second deleter would race it.
//
// Requires `evolution.enabled` (the kill switch): `Harness.gc` calls `assertEnabled` first, so with
// evolution off even a dry run is refused. A dry run on a fresh install still opens (creates)
// `learning/evolution/archive.db`, because the reference set comes from it.
//
// Enforcers, by guarantee (rule 12):
//   - only unreferenced blobs go ... `planBlobGc` (extensions/harness-evolution/src/gc.ts) over
//       `SQLiteEvolutionArchive.blobRefs()`; `__tests__/harness-gc.test.ts` "keeps every referenced blob".
//   - never races a run or an init . `Harness.gc` (--apply) takes `acquireEvolutionLockOrHolder` for the
//       UNION of archived personalities and `evolution.personalities`, THEN reads `blobRefs()`. A held
//       lock refuses (`JOB_LOCK_FAILED`). `Harness.init` takes the same lock. This, not mtime, is what
//       protects a blob a writer is about to re-use: `FsContentStore.put` is a no-op when the blob
//       exists, so re-use does not refresh its mtime. Pinned by "refuses while a run holds the evolution
//       lock" and "an orphan re-used by a later init survives".
//   - grace window ................. blobs younger than `GC_GRACE_MS` are skipped: covers only a blob NEWLY
//       written whose variant row is not inserted yet (`VariantBlobs.put` precedes `insertVariant`), and
//       only as a second line behind the lock.
//   - dry run is the default ....... `apply` must be true; `__tests__/harness-gc.test.ts` "dry run".
//   - only files shaped like blobs . `FsContentStore.listHashes` (extensions/cas-fs) lists `<2 hex>/<62 hex>`
//       only; the layout lives nowhere else.
// Deletion goes through the concrete `FsContentStore.remove`: `ContentStore` is frozen at four methods.

import type { FsContentStore } from '@ethosagent/cas-fs';
import { type BlobGcPlan, planBlobGc } from '@ethosagent/harness-evolution';
import type { Logger } from '@ethosagent/types';

/** A NEWLY written blob younger than this is never collected (see the grace note above). */
export const GC_GRACE_MS = 10 * 60_000;

export interface GcReport {
  applied: boolean;
  /** Blobs on disk. */
  present: number;
  /** Present blobs a manifest names. */
  kept: number;
  /** Unreferenced blobs old enough to collect (removed when `applied`), sorted. */
  removed: string[];
  /** Unreferenced blobs inside the grace window, left alone. */
  skippedRecent: number;
}

export interface GcRequest {
  /** Delete. Default false: a dry run that only reports. */
  apply?: boolean;
  /** Epoch-ms clock (tests). */
  now?: () => number;
}

export async function collectBlobs(deps: {
  store: FsContentStore;
  referenced: ReadonlySet<string>;
  apply: boolean;
  now: number;
  log: Logger;
}): Promise<GcReport> {
  const present = await deps.store.listHashes();
  const plan: BlobGcPlan = planBlobGc(deps.referenced, present);
  const mtimes = await deps.store.mtimesOf(plan.remove);
  const removed: string[] = [];
  let skippedRecent = 0;
  for (const hash of plan.remove) {
    const at = mtimes.get(hash) ?? null;
    if (at !== null && deps.now - at < GC_GRACE_MS) {
      skippedRecent += 1;
      continue;
    }
    if (deps.apply) {
      try {
        await deps.store.remove(hash);
      } catch (err) {
        deps.log.warn('harness gc: blob not removed', { hash, err: String(err) });
        continue;
      }
    }
    removed.push(hash);
  }
  return {
    applied: deps.apply,
    present: present.length,
    kept: plan.keep.length,
    removed,
    skippedRecent,
  };
}
