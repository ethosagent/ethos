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
  let terminal: string[] = ['g1'];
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
  const store = new EvidenceStore({
    cas,
    rows,
    now: () => t,
    allGoalIds: () => ['g1'],
    terminalGoalIds: () => terminal,
  });
  return {
    store,
    cas,
    all,
    setNow: (n: number) => {
      t = n;
    },
    setTerminal: (ids: string[]) => {
      terminal = ids;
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
    expect(await store.prune({ olderThanMs: 1 })).toEqual({
      goals: 1,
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
    const preview = await store.prune({ olderThanMs: 1, dryRun: true });
    expect(preview).toEqual({
      goals: 1,
      purged: 1,
      keptShared: 0,
      blobsRemoved: 1,
      bytesFreed: 10,
    });
    expect(all.every((r) => r.purgedAt === null)).toBe(true);
    expect(cas.blobs.has(lone.contentSha256)).toBe(true);
    expect(await store.prune({ olderThanMs: 1 })).toEqual(preview);
    expect(cas.blobs.has(lone.contentSha256)).toBe(false);
  });
});

describe('EvidenceStore.prune selects terminal goals itself', () => {
  it('a goal that is not terminal when prune runs keeps its evidence; one that is terminal loses it', async () => {
    const { store, all, setNow, setTerminal } = setup();
    await store.put({ ...base, text: 'old-bytes' });
    setNow(10_000);
    setTerminal([]);
    expect(await store.prune({ olderThanMs: 1 })).toMatchObject({ goals: 0, purged: 0 });
    expect(all.every((r) => r.purgedAt === null)).toBe(true);
    setTerminal(['g1']);
    expect(await store.prune({ olderThanMs: 1 })).toMatchObject({ goals: 1, purged: 1 });
  });

  it('P8: a second prune finds nothing left to purge', async () => {
    const { store, setNow } = setup();
    await store.put({ ...base, text: 'old-bytes' });
    setNow(10_000);
    expect(await store.prune({ olderThanMs: 1 })).toMatchObject({ purged: 1, blobsRemoved: 1 });
    expect(await store.prune({ olderThanMs: 1 })).toEqual({
      goals: 1,
      purged: 0,
      keptShared: 0,
      blobsRemoved: 0,
      bytesFreed: 0,
    });
  });
});
