// Root planning (plan 05 D16): hash live's mutable surface into a manifest; reuse it when the
// archive has it, else start a new epoch. `planRoot` reads and hashes only; `insertRoot` writes
// archive rows and blobs (never a live file). Shared by `runClimb` and `ethos harness init`.

import type { VariantBlobs } from './blobs';
import type { LivePersonality } from './generation';
import { variantIdOf } from './manifest';
import type { SQLiteEvolutionArchive } from './store';
import { descriptorOf } from './surface';
import type { VariantManifest, VariantRow } from './types';

export interface RootPlan {
  liveId: string;
  live: LivePersonality;
  hashes: VariantManifest['files'];
  /** True when the live manifest is already in the archive. */
  existed: boolean;
  epoch: number;
  epochRootId: string;
  /** `live_pointer` target when it is archived, else null (only used for a new root). */
  parentId: string | null;
}

export async function planRoot(
  deps: {
    archive: SQLiteEvolutionArchive;
    blobs: VariantBlobs;
    readLive(personalityId: string): Promise<LivePersonality>;
  },
  personalityId: string,
): Promise<RootPlan> {
  const { archive, blobs } = deps;
  const live = await deps.readLive(personalityId);
  const hashes = blobs.hashesOf(live.files);
  const liveId = variantIdOf({ personalityId, files: hashes });
  const existing = archive.getVariant(liveId);
  if (existing) {
    const epochRoot = archive.variants(personalityId, {
      epoch: existing.epoch,
      status: ['root'],
    })[0];
    return {
      liveId,
      live,
      hashes,
      existed: true,
      epoch: existing.epoch,
      epochRootId: epoch(epochRoot?.id, liveId),
      parentId: null,
    };
  }
  const known = archive.variants(personalityId);
  const pointer = archive.live(personalityId);
  return {
    liveId,
    live,
    hashes,
    existed: false,
    epoch: known.length === 0 ? 0 : Math.max(...known.map((v) => v.epoch)) + 1,
    epochRootId: liveId,
    parentId: pointer !== null && archive.getVariant(pointer) ? pointer : null,
  };
}

function epoch(id: string | undefined, fallback: string): string {
  return id ?? fallback;
}

/** Insert the planned root (idempotent) with its blobs. */
export async function insertRoot(
  deps: { archive: SQLiteEvolutionArchive; blobs: VariantBlobs; now: () => string },
  plan: RootPlan,
  personalityId: string,
  runId: string | null,
): Promise<void> {
  if (plan.existed) return;
  await deps.blobs.put(plan.live.files);
  const row: VariantRow = {
    id: plan.liveId,
    personalityId,
    parentId: plan.parentId,
    epoch: plan.epoch,
    origin: 'live',
    manifest: plan.hashes,
    op: null,
    status: 'root',
    statusReason: null,
    ...descriptorOf(plan.live.files),
    runId,
    generation: null,
    promotionState: 'none',
    candidateId: null,
    createdAt: deps.now(),
  };
  deps.archive.insertVariant(row);
}
