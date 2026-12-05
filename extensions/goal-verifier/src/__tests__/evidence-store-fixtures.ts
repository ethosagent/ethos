import type { EvidenceRow, GoalVerificationStore } from '@ethosagent/types';
import { sha256Hex } from '../canonical';
import { type EvidenceBlobStore, EvidenceStore } from '../evidence-store';

export class MemCas implements EvidenceBlobStore {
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

export type Rows = Pick<
  GoalVerificationStore,
  'appendEvidence' | 'listEvidence' | 'markEvidencePurged'
>;

export function memRows(clock: () => number): Rows & { all: EvidenceRow[] } {
  const all: EvidenceRow[] = [];
  return {
    all,
    appendEvidence(row) {
      const r: EvidenceRow = {
        ...row,
        id: `e${all.length + 1}`,
        createdAt: clock(),
        purgedAt: null,
      };
      all.push(r);
      return r;
    },
    listEvidence(goalId) {
      return all.filter((r) => r.goalId === goalId);
    },
    markEvidencePurged(ids, at) {
      for (const r of all) if (ids.includes(r.id)) r.purgedAt = at;
    },
  };
}

export function setup(baselineCapBytes?: number) {
  let t = 1_000;
  const cas = new MemCas();
  const rows = memRows(() => t);
  const store = new EvidenceStore({
    cas,
    rows,
    now: () => t,
    allGoalIds: () => [...new Set(rows.all.map((r) => r.goalId))],
    terminalGoalIds: () => ['g1'],
    ...(baselineCapBytes === undefined ? {} : { baselineCapBytes }),
  });
  return { cas, rows, store, setNow: (n: number) => (t = n) };
}

export const base = {
  goalId: 'g1',
  attemptN: 1,
  criterionId: 'c1',
  kind: 'check_stdout' as const,
  producer: 'runner' as const,
  mime: 'text/plain',
};
