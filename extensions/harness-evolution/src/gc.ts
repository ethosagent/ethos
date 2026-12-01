// `ethos harness gc`, the pure half (plan 05 Task G3): which blobs may go.
//
// Enforcers, by guarantee (rule 12):
//   - only unreferenced blobs are removed ... `planBlobGc`: a hash named by ANY variant manifest
//       (`SQLiteEvolutionArchive.blobRefs`, every personality and status) is kept, so lineage, roots,
//       promoted / rolled_back variants and pending candidates stay loadable. Variant rows are never
//       deleted, hence the keep set is "everything a row names"; pinned by `__tests__/gc.test.ts`.
//   - the deletion itself is in packages/wiring/src/harness-gc.ts (this package holds no `Storage`).

export interface BlobGcPlan {
  /** Present blobs a manifest names. */
  keep: string[];
  /** Present blobs no manifest names, sorted. */
  remove: string[];
}

export function planBlobGc(referenced: ReadonlySet<string>, present: Iterable<string>): BlobGcPlan {
  const keep: string[] = [];
  const remove: string[] = [];
  for (const hash of new Set(present)) (referenced.has(hash) ? keep : remove).push(hash);
  return { keep: keep.sort(), remove: remove.sort() };
}
