import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { sha256Hex, terminalGoals } from '@ethosagent/goal-verifier';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireSentinelLock } from '../backup/sentinel-lock';
import { goalEvidenceLockPath, LockedEvidenceStore } from '../goal-evidence-lock';

// Why this test exists: EvidenceStore's put/prune exclusion is in-process only (evidence-store.ts, header
// limitation "Across processes there is no such gate"). LockedEvidenceStore adds the one sentinel lock the
// task D4 carry asks for. Each test names the guarantee it pins.

class SlowCas {
  readonly blobs = new Map<string, string>();
  readonly log: string[] = [];
  gate: Promise<void> = Promise.resolve();
  async put(content: string) {
    this.log.push('put:start');
    await this.gate;
    const h = sha256Hex(content);
    this.blobs.set(h, content);
    this.log.push('put:end');
    return h;
  }
  async get(h: string) {
    return this.blobs.get(h) ?? null;
  }
  async has(h: string) {
    return this.blobs.has(h);
  }
  hash(content: string) {
    return sha256Hex(content);
  }
  async remove(h: string) {
    this.log.push('remove');
    this.blobs.delete(h);
  }
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ev-lock-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function mk(cas: SlowCas, store: SQLiteGoalStore, waitMs = 2000) {
  return new LockedEvidenceStore(
    {
      cas,
      rows: store,
      allGoalIds: () => store.list().map((g) => g.id),
      terminalGoalIds: () => terminalGoals(store.list()).map((g) => g.id),
    },
    { path: goalEvidenceLockPath(dir), waitMs },
  );
}

const mkGoal = (store: SQLiteGoalStore, text: string) =>
  store.create({ userId: 'u', personalityId: 'p', origin: 'cli', title: text, goalText: text });

const input = (goalId: string, text: string) => ({
  goalId,
  attemptN: 1,
  criterionId: 'c1',
  kind: 'check_stdout' as const,
  producer: 'runner' as const,
  mime: 'text/plain',
  text,
});

describe('LockedEvidenceStore', () => {
  it('the lock lives under goals/, next to the evidence root', () => {
    expect(goalEvidenceLockPath('/h')).toBe(join('/h', 'goals', '.evidence.lock'));
  });

  it('a put waits for a lock another process holds, then runs', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = mkGoal(store, 'x');
    const cas = new SlowCas();
    const ev = mk(cas, store);
    const release = await acquireSentinelLock({
      lockPath: goalEvidenceLockPath(dir),
      timeoutMs: 0,
      retryMs: 5,
      unreadableStaleMs: 60_000,
      refusal: () => 'held',
    });
    let done = false;
    const p = ev.put(input(g.id, 'hello')).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(done).toBe(false);
    expect(cas.log).toEqual([]);
    release();
    await p;
    expect(done).toBe(true);
    expect(cas.log).toEqual(['put:start', 'put:end']);
  });

  it('two stores on one root exclude each other: a prune in B does not start inside a put in A', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = mkGoal(store, 'x');
    const casA = new SlowCas();
    const casB = new SlowCas();
    const shared: string[] = [];
    let open!: () => void;
    casA.gate = new Promise<void>((r) => {
      open = r;
    });
    const a = mk(casA, store);
    const b = mk(casB, store);
    const putA = a.put(input(g.id, 'one')).then(() => shared.push('A put done'));
    await new Promise((r) => setTimeout(r, 60));
    const pruneB = b.prune({ olderThanMs: 0 }).then(() => shared.push('B prune done'));
    await new Promise((r) => setTimeout(r, 120));
    expect(shared).toEqual([]); // A's put is mid-flight; B's prune is waiting on the sentinel
    open();
    await Promise.all([putA, pruneB]);
    expect(shared).toEqual(['A put done', 'B prune done']);
  });

  it('a prune holds the lock a put waits for', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = mkGoal(store, 'x');
    const cas = new SlowCas();
    const ev = mk(cas, store);
    const order: string[] = [];
    const prune = ev.prune({ olderThanMs: 0 }).then(() => order.push('prune'));
    const put = ev.put(input(g.id, 'two')).then(() => order.push('put'));
    await Promise.all([prune, put]);
    expect(order).toEqual(['prune', 'put']);
  });

  it('puts in one process queue behind each other instead of re-entering the sentinel', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = mkGoal(store, 'x');
    const cas = new SlowCas();
    const ev = mk(cas, store);
    await Promise.all([
      ev.put(input(g.id, 'a')),
      ev.put(input(g.id, 'b')),
      ev.put(input(g.id, 'c')),
    ]);
    expect(cas.log).toEqual([
      'put:start',
      'put:end',
      'put:start',
      'put:end',
      'put:start',
      'put:end',
    ]);
  });

  it('the lock is released when the guarded call throws', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = mkGoal(store, 'x');
    const cas = new SlowCas();
    const ev = mk(cas, store, 200);
    await expect(ev.put({ ...input(g.id, 'x'), mime: 'image/png;base64' })).rejects.toThrow(
      /base64/,
    );
    await expect(ev.put(input(g.id, 'fine'))).resolves.toBeDefined();
  });

  it('a lock that stays held past waitMs refuses with the operator-facing text', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = mkGoal(store, 'x');
    const ev = mk(new SlowCas(), store, 80);
    const release = await acquireSentinelLock({
      lockPath: goalEvidenceLockPath(dir),
      timeoutMs: 0,
      retryMs: 5,
      unreadableStaleMs: 60_000,
      refusal: () => 'held',
    });
    await expect(ev.put(input(g.id, 'x'))).rejects.toThrow(/goal evidence: .*still held/);
    release();
  });

  it('prune sees every goal id, so a blob a terminal goal still references survives', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const a = mkGoal(store, 'a');
    const b = mkGoal(store, 'b');
    const cas = new SlowCas();
    const ev = mk(cas, store);
    await ev.put(input(a.id, 'shared bytes'));
    await ev.put(input(b.id, 'shared bytes'));
    store.updateStatus(a.id, 'completed');
    const r = await ev.prune({ olderThanMs: 0 });
    expect(r.purged).toBe(1);
    expect(r.keptShared).toBe(1);
    expect(cas.blobs.size).toBe(1);
  });

  it('prune picks the terminal goals after it gets the lock, not when it was called', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = mkGoal(store, 'x');
    const cas = new SlowCas();
    const ev = mk(cas, store);
    await ev.put(input(g.id, 'old bytes'));
    const release = await acquireSentinelLock({
      lockPath: goalEvidenceLockPath(dir),
      timeoutMs: 0,
      retryMs: 5,
      unreadableStaleMs: 60_000,
      refusal: () => 'held',
    });
    // The goal is still queued (not terminal) when prune is called; it finishes while prune waits.
    const pruned = ev.prune({ olderThanMs: 0 });
    store.updateStatus(g.id, 'completed');
    release();
    expect(await pruned).toMatchObject({ goals: 1, purged: 1 });
  });

  it('a goal resumed while prune waits for the lock is not pruned', async () => {
    const store = new SQLiteGoalStore(':memory:');
    const g = mkGoal(store, 'x');
    store.updateStatus(g.id, 'failed', { errorText: 'x' });
    const ev = mk(new SlowCas(), store);
    await ev.put(input(g.id, 'old bytes'));
    const release = await acquireSentinelLock({
      lockPath: goalEvidenceLockPath(dir),
      timeoutMs: 0,
      retryMs: 5,
      unreadableStaleMs: 60_000,
      refusal: () => 'held',
    });
    const pruned = ev.prune({ olderThanMs: 0 });
    store.updateStatus(g.id, 'running');
    release();
    expect(await pruned).toMatchObject({ goals: 0, purged: 0 });
  });
});
