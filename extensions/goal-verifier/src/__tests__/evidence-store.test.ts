import type { EvidenceRow, GoalVerificationStore } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../canonical';
import {
  EVIDENCE_BLOB_CAP,
  EVIDENCE_GOAL_CAP,
  type EvidenceBlobStore,
  EvidenceStore,
  EvidenceStoreError,
} from '../evidence-store';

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

type Rows = Pick<GoalVerificationStore, 'appendEvidence' | 'listEvidence' | 'markEvidencePurged'>;

function memRows(clock: () => number): Rows & { all: EvidenceRow[] } {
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

function setup(baselineCapBytes?: number) {
  let t = 1_000;
  const cas = new MemCas();
  const rows = memRows(() => t);
  const store = new EvidenceStore({
    cas,
    rows,
    now: () => t,
    allGoalIds: () => [...new Set(rows.all.map((r) => r.goalId))],
    ...(baselineCapBytes === undefined ? {} : { baselineCapBytes }),
  });
  return { cas, rows, store, setNow: (n: number) => (t = n) };
}

const base = {
  goalId: 'g1',
  attemptN: 1,
  criterionId: 'c1',
  kind: 'check_stdout' as const,
  producer: 'runner' as const,
  mime: 'text/plain',
};

describe('EvidenceStore.put', () => {
  it('R8 resolved secret scrubbed', async () => {
    const { store, cas } = setup();
    const dsn = 'postgres://u:p@h/db';
    const row = await store.put({
      ...base,
      text: `connecting to ${dsn} ... ok; again ${dsn}`,
      secretValues: new Map([['DB_URL', dsn]]),
    });
    const stored = cas.blobs.get(row.contentSha256) ?? '';
    expect(stored).not.toContain(dsn);
    expect(stored).not.toContain('u:p@h');
    expect(stored).toContain('[REDACTED:secret:DB_URL]');
    expect(row.redacted).toBe(false);
  });

  it('scrubs the longest secret first', async () => {
    const { store, cas } = setup();
    const row = await store.put({
      ...base,
      text: 'value=abcdefgh-LONG',
      secretValues: new Map([
        ['SHORT', 'abcdefgh'],
        ['LONG', 'abcdefgh-LONG'],
      ]),
    });
    expect(cas.blobs.get(row.contentSha256)).toBe('value=[REDACTED:secret:LONG]');
  });

  it('pattern-redacted sk-ant key', async () => {
    const { store, cas } = setup();
    const key = `sk-ant-${'a1B2c3D4'.repeat(12)}`;
    const row = await store.put({ ...base, text: `key is ${key} done` });
    const stored = cas.blobs.get(row.contentSha256) ?? '';
    expect(stored).not.toContain(key);
    expect(stored).toContain('[REDACTED:');
    expect(row.redacted).toBe(false);
  });

  it('residual secret marks redacted and non-operator read refused', async () => {
    const { store } = setup();
    // The single-pass pattern sweep leaves the second key: its left boundary is the first key's tail.
    const row = await store.put({ ...base, text: 'AKIAABCDEFGHIJKLMNOPAKIAABCDEFGHIJKLMNOP' });
    expect(row.redacted).toBe(true);
    expect(await store.read(row, { operator: false })).toEqual({ refused: 'redacted' });
    const op = await store.read(row, { operator: true });
    expect('text' in op).toBe(true);
  });

  it('cap truncates', async () => {
    const { store, cas } = setup();
    const row = await store.put({ ...base, text: 'x'.repeat(EVIDENCE_BLOB_CAP + 5000) });
    expect(row.truncated).toBe(true);
    expect(row.bytes).toBeLessThanOrEqual(EVIDENCE_BLOB_CAP);
    const stored = cas.blobs.get(row.contentSha256) ?? '';
    expect(Buffer.byteLength(stored)).toBe(row.bytes);
    expect(stored).toContain('[truncated');
  });

  it('goal cap stubs', async () => {
    const { store, cas, rows } = setup();
    const per = EVIDENCE_BLOB_CAP - 100;
    const n = Math.floor(EVIDENCE_GOAL_CAP / per);
    for (let i = 0; i < n; i++) {
      // distinct content per row so each counts toward the goal total
      await store.put({ ...base, text: `${i}:`.padEnd(per, 'y') });
    }
    const over = await store.put({ ...base, text: 'z'.repeat(per) });
    expect(over.truncated).toBe(true);
    expect(over.bytes).toBeLessThan(500);
    expect(cas.blobs.get(over.contentSha256)).toContain('per-goal cap');
    expect(rows.all).toHaveLength(n + 1);
    // another goal is unaffected
    const other = await store.put({ ...base, goalId: 'g2', text: 'fine' });
    expect(other.truncated).toBe(false);
  });
});

describe('EvidenceStore.read', () => {
  it('returns the stored text', async () => {
    const { store } = setup();
    const row = await store.put({ ...base, text: 'hello' });
    expect(await store.read(row, { operator: false })).toEqual({ text: 'hello' });
  });

  it('read detects hash mismatch', async () => {
    const { store, cas } = setup();
    const row = await store.put({ ...base, text: 'hello' });
    cas.blobs.set(row.contentSha256, 'tampered');
    expect(await store.read(row, { operator: true })).toEqual({ refused: 'hash_mismatch' });
  });

  it('reports purged and missing', async () => {
    const { store, cas } = setup();
    const row = await store.put({ ...base, text: 'hello' });
    cas.blobs.delete(row.contentSha256);
    expect(await store.read(row, { operator: true })).toEqual({ refused: 'missing' });
    expect(await store.read({ ...row, purgedAt: 5 }, { operator: true })).toEqual({
      refused: 'purged',
    });
  });
});

describe('EvidenceStore.prune', () => {
  it('prune keeps lock payload and shared blobs', async () => {
    const { store, cas, rows, setNow } = setup();
    const lock = await store.put({
      ...base,
      kind: 'lock_payload',
      attemptN: null,
      criterionId: null,
      text: 'shared-bytes',
    });
    const baseline = await store.put({
      ...base,
      kind: 'baseline',
      attemptN: null,
      criterionId: null,
      text: 'baseline-bytes',
    });
    const shared = await store.put({ ...base, text: 'shared-bytes' });
    const lone = await store.put({ ...base, text: 'lone-bytes' });
    const fresh = await store.put({ ...base, text: 'fresh-bytes' });
    const freshRow = rows.all.find((r) => r.id === fresh.id);
    if (freshRow) freshRow.createdAt = 9_000;
    setNow(10_000);

    const res = await store.prune({ goalIds: ['g1'], olderThanMs: 5_000 });

    expect(res).toMatchObject({ purged: 2, keptShared: 1 });
    const byId = new Map(rows.all.map((r) => [r.id, r]));
    expect(byId.get(lock.id)?.purgedAt).toBeNull();
    expect(byId.get(baseline.id)?.purgedAt).toBeNull();
    expect(byId.get(fresh.id)?.purgedAt).toBeNull();
    expect(byId.get(shared.id)?.purgedAt).toBe(10_000);
    expect(byId.get(lone.id)?.purgedAt).toBe(10_000);
    expect(cas.blobs.has(lock.contentSha256)).toBe(true); // shared with the lock row
    expect(cas.blobs.has(lone.contentSha256)).toBe(false);
    expect(await store.read(byId.get(lone.id) as EvidenceRow, { operator: true })).toEqual({
      refused: 'purged',
    });
  });

  it('shared empty-stdout blob outside goalIds survives and stays readable', async () => {
    let t = 1_000;
    const cas = new MemCas();
    const rows = memRows(() => t);
    const store = new EvidenceStore({
      cas,
      rows,
      now: () => t,
      allGoalIds: () => ['g1', 'g2'],
    });
    await store.put({ ...base, text: 'same' });
    const other = await store.put({ ...base, goalId: 'g2', text: 'same' });
    t = 10_000;
    const res = await store.prune({ goalIds: ['g1'], olderThanMs: 1 });
    expect(res).toMatchObject({ purged: 1, keptShared: 1 });
    expect(cas.blobs.has(other.contentSha256)).toBe(true);
    expect(await store.read(other, { operator: true })).toEqual({ text: 'same' });
  });

  it('never deletes a hash referenced only by a baseline row of the pruned goal', async () => {
    const { store, cas, rows, setNow } = setup();
    const locked = await store.put({
      ...base,
      kind: 'baseline',
      attemptN: null,
      criterionId: null,
      text: 'locked-file-bytes',
    });
    const dup = await store.put({ ...base, text: 'locked-file-bytes' });
    setNow(10_000);
    await store.prune({ goalIds: ['g1'], olderThanMs: 1 });
    expect(rows.all.find((r) => r.id === dup.id)?.purgedAt).toBe(10_000);
    expect(cas.blobs.has(locked.contentSha256)).toBe(true);
  });

  it('pins the boundary: createdAt <= cutoff is purged, one newer is kept', async () => {
    const { store, rows, setNow } = setup();
    const a = await store.put({ ...base, text: 'a' });
    const b = await store.put({ ...base, text: 'b' });
    const rb = rows.all.find((r) => r.id === b.id);
    if (rb) rb.createdAt = 6_001;
    const ra = rows.all.find((r) => r.id === a.id);
    if (ra) ra.createdAt = 6_000;
    setNow(10_000);
    await store.prune({ goalIds: ['g1'], olderThanMs: 4_000 });
    expect(ra?.purgedAt).toBe(10_000);
    expect(rb?.purgedAt).toBeNull();
  });
});

describe('EvidenceStore hardening', () => {
  it('overlapping secret values leave no tail', async () => {
    const { store, cas } = setup();
    const row = await store.put({
      ...base,
      text: 'out AAABBBCCC end',
      secretValues: new Map([
        ['X', 'AAABBB'],
        ['Y', 'BBBCCC'],
      ]),
    });
    const stored = cas.blobs.get(row.contentSha256) ?? '';
    expect(stored).not.toContain('CCC');
    expect(stored).not.toContain('AAA');
    expect(stored).not.toContain('BBB');
  });

  it('refuses a secret name outside the identifier shape', async () => {
    const { store } = setup();
    await expect(
      store.put({ ...base, text: 'x', secretValues: new Map([['bad name]', 'v']]) }),
    ).rejects.toBeInstanceOf(EvidenceStoreError);
  });

  it('refuses base64 mime until screenshots land', async () => {
    const { store } = setup();
    await expect(
      store.put({ ...base, mime: 'image/png;base64', text: 'AAAA' }),
    ).rejects.toMatchObject({
      code: 'base64_unsupported',
    });
  });

  it('parallel puts at the goal cap never exceed it', async () => {
    const { store, rows } = setup();
    const per = EVIDENCE_BLOB_CAP - 100;
    const fill = Math.floor(EVIDENCE_GOAL_CAP / per) - 2;
    for (let i = 0; i < fill; i++) await store.put({ ...base, text: `${i}:`.padEnd(per, 'y') });
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => store.put({ ...base, text: `p${i}:`.padEnd(per, 'q') })),
    );
    const total = rows.all.reduce((n, r) => n + r.bytes, 0);
    expect(total).toBeLessThanOrEqual(EVIDENCE_GOAL_CAP);
    expect(rows.all.filter((r) => r.bytes < 500).length).toBeGreaterThan(0);
  });

  it('merged overlapping secrets list every name', async () => {
    const { store, cas } = setup();
    const row = await store.put({
      ...base,
      text: 'out AAABBBCCC end',
      secretValues: new Map([
        ['X', 'AAABBB'],
        ['Y', 'BBBCCC'],
      ]),
    });
    expect(cas.blobs.get(row.contentSha256)).toBe('out [REDACTED:secret:X+Y] end');
  });

  it('prune excludes in-flight puts: a blob a just-appended row references survives', async () => {
    const { store, cas, rows, setNow } = setup();
    // Mirrors FsContentStore.put: an existing blob short-circuits, then the caller resumes later.
    const origPut = cas.put.bind(cas);
    cas.put = async (c: string) => {
      const had = cas.blobs.has(cas.hash(c));
      const k = await origPut(c);
      if (had) await new Promise((r) => setTimeout(r, 20));
      return k;
    };
    await store.put({ ...base, goalId: 'g1', text: '' });
    setNow(10_000);
    const inflight = store.put({ ...base, goalId: 'g2', text: '' });
    await new Promise((r) => setTimeout(r, 5));
    await store.prune({ goalIds: ['g1'], olderThanMs: 1 });
    const row = await inflight;
    expect(rows.all.find((r) => r.id === row.id)?.purgedAt).toBeNull();
    expect(await store.read(row, { operator: true })).toEqual({ text: '' });
  });

  it('prune marks rows purged before removing bytes and surfaces a remove failure afterwards', async () => {
    const { store, cas, rows, setNow } = setup();
    const row = await store.put({ ...base, text: 'doomed' });
    cas.remove = async () => {
      throw new Error('disk gone');
    };
    setNow(10_000);
    await expect(store.prune({ goalIds: ['g1'], olderThanMs: 1 })).rejects.toThrow('disk gone');
    expect(rows.all.find((r) => r.id === row.id)?.purgedAt).toBe(10_000);
  });
});

describe('EvidenceStore.putLockedFile', () => {
  it('N2d: prune waits for an in-flight putLockedFile (the in-process gate)', async () => {
    const cas = new MemCas();
    const rows = memRows(() => 10_000);
    const store = new EvidenceStore({ cas, rows, allGoalIds: () => ['g1'], now: () => 10_000 });
    const text = 'locked fixture\n';
    const origPut = cas.put.bind(cas);
    cas.put = async (c: string) => {
      await new Promise((r) => setTimeout(r, 20));
      return origPut(c);
    };
    const order: string[] = [];
    const put = store
      .putLockedFile({ goalId: 'g1', path: 'a', text, sha256: sha256Hex(text) })
      .then(() => order.push('put'));
    await new Promise((r) => setTimeout(r, 5));
    const prune = store.prune({ goalIds: ['g1'], olderThanMs: 1 }).then(() => order.push('prune'));
    await Promise.all([put, prune]);
    expect(order).toEqual(['put', 'prune']);
    expect(cas.blobs.has(sha256Hex(text))).toBe(true);
  });

  it('N2d reverse: putLockedFile waits for a prune in progress', async () => {
    const { store, cas, setNow } = setup();
    await store.put({ ...base, text: 'old output' });
    setNow(10_000);
    // Hold the prune open (it holds the exclusive gate) until the put has been requested.
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const origRemove = cas.remove.bind(cas);
    cas.remove = async (h: string) => {
      await held;
      return origRemove(h);
    };
    const text = 'locked fixture\n';
    const order: string[] = [];
    const prune = store.prune({ goalIds: ['g1'], olderThanMs: 1 }).then(() => order.push('prune'));
    await new Promise((r) => setTimeout(r, 5));
    const put = store
      .putLockedFile({ goalId: 'g1', path: 'a', text, sha256: sha256Hex(text) })
      .then(() => order.push('put'));
    await new Promise((r) => setTimeout(r, 5));
    expect(order).toEqual([]);
    release();
    await Promise.all([put, prune]);
    expect(order).toEqual(['prune', 'put']);
  });

  const lockedText = 'const KEY = "AKIAIOSFODNN7EXAMPLE";\nexpect(1).toBe(1);\n';
  const lockedSha = sha256Hex(lockedText);

  it('P12 stores the raw bytes unredacted, as a baseline row a non-operator cannot read', async () => {
    const { store, cas } = setup();
    const row = await store.putLockedFile({
      goalId: 'g1',
      path: 'tests/a.test.ts',
      text: lockedText,
      sha256: lockedSha,
    });
    expect(row).toMatchObject({
      kind: 'baseline',
      producer: 'runner',
      redacted: true,
      truncated: false,
      contentSha256: lockedSha,
    });
    expect(cas.blobs.get(lockedSha)).toBe(lockedText);
    expect(await store.read(row, { operator: false })).toEqual({ refused: 'redacted' });
    expect(await store.read(row, { operator: true })).toEqual({ text: lockedText });
  });

  it('refuses bytes that do not hash to the lock sha', async () => {
    const { store, cas } = setup();
    await expect(
      store.putLockedFile({ goalId: 'g1', path: 'a', text: 'other', sha256: lockedSha }),
    ).rejects.toMatchObject({ code: 'locked_file_hash_mismatch' });
    expect(cas.blobs.size).toBe(0);
  });

  it('refuses a file over the blob cap instead of truncating it', async () => {
    const { store } = setup();
    const big = 'x'.repeat(EVIDENCE_BLOB_CAP + 1);
    await expect(
      store.putLockedFile({ goalId: 'g1', path: 'a', text: big, sha256: sha256Hex(big) }),
    ).rejects.toMatchObject({ code: 'locked_file_too_large' });
  });

  it('tags the row with a criterion id and takes a larger per-blob ceiling (the workspace baseline)', async () => {
    const { store, rows } = setup();
    const big = 'z'.repeat(EVIDENCE_BLOB_CAP + 10);
    const row = await store.putLockedFile({
      goalId: 'g1',
      path: '(workspace baseline)',
      text: big,
      sha256: sha256Hex(big),
      criterionId: 'workspace_manifest',
      maxBytes: EVIDENCE_GOAL_CAP,
    });
    expect(row).toMatchObject({
      kind: 'baseline',
      producer: 'runner',
      criterionId: 'workspace_manifest',
    });
    expect(rows.all).toHaveLength(1);
    expect(await store.read(row, { operator: false })).toEqual({ refused: 'redacted' });
    expect(await store.read(row, { operator: true })).toEqual({ text: big });
  });

  it('refuses, never stubs, once the baseline cap is reached; parallel puts reserve atomically', async () => {
    const { store } = setup(EVIDENCE_GOAL_CAP);
    const chunk = 'y'.repeat(EVIDENCE_BLOB_CAP - 10);
    const texts = Array.from({ length: 40 }, (_, i) => `${i}${chunk}`);
    const results = await Promise.allSettled(
      texts.map((text, i) =>
        store.putLockedFile({ goalId: 'g1', path: `f${i}`, text, sha256: sha256Hex(text) }),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const refused = results.filter(
      (r) => r.status === 'rejected' && r.reason?.code === 'goal_cap_reached',
    ).length;
    expect(ok).toBe(Math.floor(EVIDENCE_GOAL_CAP / (EVIDENCE_BLOB_CAP - 9)));
    expect(ok + refused).toBe(40);
  });

  it('P23 a large baseline does not consume the goal budget', async () => {
    const { store, rows } = setup();
    const nul = String.fromCharCode(0);
    // ~16 MiB, far over the 1 MiB blob cap on purpose
    const listing = ['p', 'f', '644', '1', 'd', ''].join(nul).repeat(1_000_000);
    await store.putLockedFile({
      goalId: 'g1',
      path: '(workspace baseline)',
      text: listing,
      sha256: sha256Hex(listing),
      criterionId: 'workspace_manifest',
      maxBytes: Number.MAX_SAFE_INTEGER,
    });
    // 31 MiB of ordinary evidence still fits beside it: nothing becomes an omitted stub.
    const chunk = 'z'.repeat(EVIDENCE_BLOB_CAP - 100);
    for (let n = 0; n < 31; n++) {
      const row = await store.put({ ...base, text: `${n}${chunk}` });
      expect(row.truncated).toBe(false);
    }
    expect(rows.all.filter((r) => r.kind === 'check_stdout')).toHaveLength(31);
  });

  it('P23 the baseline has its own ceiling and refuses (never stubs) beyond it', async () => {
    const { store } = setup(100);
    const text = 'a'.repeat(80);
    await store.putLockedFile({ goalId: 'g1', path: 'one', text, sha256: sha256Hex(text) });
    const more = 'b'.repeat(40);
    await expect(
      store.putLockedFile({ goalId: 'g1', path: 'two', text: more, sha256: sha256Hex(more) }),
    ).rejects.toMatchObject({ code: 'goal_cap_reached' });
  });

  it('redactText scrubs exact secret values, then known token shapes', () => {
    const { store } = setup();
    const out = store.redactText(
      'value hunter2-secret and AKIAIOSFODNN7EXAMPLE',
      new Map([['PW', 'hunter2-secret']]),
    );
    expect(out).not.toContain('hunter2-secret');
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('prune never removes a locked file', async () => {
    const { store, cas, setNow } = setup();
    await store.putLockedFile({ goalId: 'g1', path: 'a', text: lockedText, sha256: lockedSha });
    setNow(10_000_000);
    await store.prune({ goalIds: ['g1'], olderThanMs: 1 });
    expect(cas.blobs.has(lockedSha)).toBe(true);
  });
});
