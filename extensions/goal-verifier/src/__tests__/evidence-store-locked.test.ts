import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../canonical';
import { EVIDENCE_BLOB_CAP, EVIDENCE_GOAL_CAP, EvidenceStore } from '../evidence-store';
import { base, MemCas, memRows, setup } from './evidence-store-fixtures';

describe('EvidenceStore.putLockedFile', () => {
  it('N2d: prune waits for an in-flight putLockedFile (the in-process gate)', async () => {
    const cas = new MemCas();
    const rows = memRows(() => 10_000);
    const store = new EvidenceStore({
      cas,
      rows,
      allGoalIds: () => ['g1'],
      terminalGoalIds: () => ['g1'],
      now: () => 10_000,
    });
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
    const prune = store.prune({ olderThanMs: 1 }).then(() => order.push('prune'));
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
    const prune = store.prune({ olderThanMs: 1 }).then(() => order.push('prune'));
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
    await store.prune({ olderThanMs: 1 });
    expect(cas.blobs.has(lockedSha)).toBe(true);
  });
});
