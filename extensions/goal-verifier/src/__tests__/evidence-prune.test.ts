import type { EvidenceRow, GoalVerificationStore } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../canonical';
import { type EvidenceBlobStore, EvidenceStore } from '../evidence-store';

// The counts `ethos goals evidence prune` prints, and `dryRun` (a preview that changes nothing).
// Which rows and blobs prune may touch is pinned in evidence-store.test.ts ("EvidenceStore.prune").

class MemCas implements EvidenceBlobStore {
  readonly blobs = new Map<string, string>();
  async put(content: string): Promise<string> {
    const h = this.hash(content);
    this.blobs.set(h, content);
    return h;
  }
  async get(hash: string): Promise<string | null> {
    return this.blobs.get(hash) ?? null;
  }
  async has(hash: string): Promise<boolean> {
    return this.blobs.has(hash);
  }
  hash(content: string): string {
    return sha256Hex(content);
  }
  async remove(hash: string): Promise<void> {
    this.blobs.delete(hash);
  }
}

function setup() {
  let t = 1_000;
  const cas = new MemCas();
  const all: EvidenceRow[] = [];
  const rows: Pick<
    GoalVerificationStore,
    'appendEvidence' | 'listEvidence' | 'markEvidencePurged'
  > = {
    appendEvidence(row) {
      const r: EvidenceRow = { ...row, id: `e${all.length + 1}`, createdAt: t, purgedAt: null };
      all.push(r);
      return r;
    },
    listEvidence: (goalId) => all.filter((r) => r.goalId === goalId),
    markEvidencePurged(ids, at) {
      for (const r of all) if (ids.includes(r.id)) r.purgedAt = at;
    },
  };
  const store = new EvidenceStore({ cas, rows, now: () => t, allGoalIds: () => ['g1'] });
  return {
    store,
    cas,
    all,
    setNow: (n: number) => {
      t = n;
    },
  };
}

const base = {
  goalId: 'g1',
  attemptN: 1,
  criterionId: 'c1',
  kind: 'check_stdout',
  producer: 'runner',
  mime: 'text/plain',
} as const;

describe('EvidenceStore.prune counts', () => {
  it('counts rows, blobs removed, shared blobs kept and bytes freed', async () => {
    const { store, cas, setNow } = setup();
    const lock = await store.put({ ...base, kind: 'lock_payload', text: 'shared' });
    await store.put({ ...base, text: 'shared' });
    const lone = await store.put({ ...base, text: 'lone-bytes' });
    setNow(10_000);
    expect(await store.prune({ goalIds: ['g1'], olderThanMs: 1 })).toEqual({
      purged: 2,
      keptShared: 1,
      blobsRemoved: 1,
      bytesFreed: 10,
    });
    expect(cas.blobs.has(lock.contentSha256)).toBe(true);
    expect(cas.blobs.has(lone.contentSha256)).toBe(false);
  });

  it('dryRun reports the same counts and changes nothing', async () => {
    const { store, cas, all, setNow } = setup();
    const lone = await store.put({ ...base, text: 'lone-bytes' });
    await store.put({ ...base, kind: 'lock_payload', text: 'lock' });
    setNow(10_000);
    const preview = await store.prune({ goalIds: ['g1'], olderThanMs: 1, dryRun: true });
    expect(preview).toEqual({ purged: 1, keptShared: 0, blobsRemoved: 1, bytesFreed: 10 });
    expect(all.every((r) => r.purgedAt === null)).toBe(true);
    expect(cas.blobs.has(lone.contentSha256)).toBe(true);
    expect(await store.prune({ goalIds: ['g1'], olderThanMs: 1 })).toEqual(preview);
    expect(cas.blobs.has(lone.contentSha256)).toBe(false);
  });
});
