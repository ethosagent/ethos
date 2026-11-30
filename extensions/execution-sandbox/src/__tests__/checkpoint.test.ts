// Snapshot on exec end (checkpoint.ts, manager.ts `checkpoint` callback), plan sandbox-closeout T6.
import type { Logger, SandboxHandle } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { ExecEndCheckpoints } from '../checkpoint';
import { SandboxLifecycleManager } from '../manager';
import { collectExec } from '../testing';
import { BASE_SPEC, setup } from './manager-helpers';

const TTL = 3_600_000;
const KEY = 'session:s1';

function rig(over: Parameters<typeof setup>[1] = {}, fake: Parameters<typeof setup>[0] = {}) {
  return setup(
    {
      mode: 'filesystem',
      snapshot: true,
      idleBackstop: 'terminate',
      deleteSnapshot: true,
      snapshotTtlMs: TTL,
      ...fake,
    },
    { checkpointOnExecEnd: true, ...over },
  );
}

type Rig = ReturnType<typeof rig>;

async function run(s: Rig, cmd: string) {
  const r = await s.manager.exec(KEY, cmd, { env: {} });
  return collectExec(r.chunks);
}
const settled = async (s: Rig) => {
  for (let i = 0; i < 200 && s.manager.inFlightCount(KEY) > 0; i++) {
    await new Promise((r) => setTimeout(r, 1));
  }
};
const calls = (s: Rig, method: string) => s.fake.calls.filter((c) => c.method === method);

describe('exec-end checkpoints', () => {
  it('records the snapshot on the row: ref, filesystem mode, expiry = now + ttl', async () => {
    const s = rig();
    await run(s, 'echo hi > a.txt');
    await settled(s);
    const row = s.ledger.getByKey(KEY);
    expect(row?.snapshotRef).toBe(s.fake.control.snapshotRefs()[0]);
    expect(row?.snapshotMode).toBe('filesystem');
    expect(row?.snapshotExpiresAt).toBe(s.c.now + TTL);
    expect(s.ledger.events(KEY).find((e) => e.kind === 'checkpoint')?.ok).toBe(true);
  });

  it('a terminated box is restored once from the checkpoint and the file is back', async () => {
    const s = rig();
    await run(s, 'echo hi > a.txt');
    await settled(s);
    const row = s.ledger.getByKey(KEY);
    s.fake.control.terminateBox(row?.providerSandboxId ?? '');
    const out = await run(s, 'cat a.txt');
    expect(out.stdout.trim()).toBe('hi');
    const restores = calls(s, 'restore');
    expect(restores).toHaveLength(1);
    expect(restores[0]?.args[0]).toMatchObject({ snapshotRef: row?.snapshotRef });
    expect(s.ledger.getByKey(KEY)?.state).toBe('running');
  });

  it('execs ending during one flight add at most one more snapshot and the earlier ref is deleted', async () => {
    const s = rig({}, { faults: { slowSnapshotMs: 30 } });
    await run(s, 'echo 1 > a.txt');
    await run(s, 'echo 2 > a.txt');
    await run(s, 'echo 3 > a.txt');
    await settled(s);
    const snaps = calls(s, 'snapshot');
    expect(snaps).toHaveLength(2);
    const refs = s.fake.control.snapshotRefs();
    expect(refs).toHaveLength(1);
    expect(calls(s, 'deleteSnapshot')).toHaveLength(1);
    expect(s.ledger.getByKey(KEY)?.snapshotRef).toBe(refs[0]);
    expect(calls(s, 'deleteSnapshot')[0]?.args[0]).not.toBe(refs[0]);
  });

  it('hibernate waits for an in-flight checkpoint', async () => {
    const s = rig({}, { faults: { slowSnapshotMs: 40 } });
    await run(s, 'echo hi > a.txt');
    expect(s.manager.inFlightCount(KEY)).toBeGreaterThan(0);
    await s.manager.hibernate(KEY, 'test');
    const order = s.fake.calls
      .map((c) => c.method)
      .filter((m) => ['snapshot', 'hibernate'].includes(m));
    expect(order).toEqual(['snapshot', 'hibernate']);
    expect(s.ledger.getByKey(KEY)?.state).toBe('hibernated');
  });

  it('a failing snapshot records checkpoint ok=false and the exec still succeeds', async () => {
    const s = rig({}, { faults: { snapshotFails: true } });
    const out = await run(s, 'echo hi');
    await settled(s);
    expect(out.code).toBe(0);
    const ev = s.ledger.events(KEY).find((e) => e.kind === 'checkpoint');
    expect(ev?.ok).toBe(false);
    expect(s.ledger.getByKey(KEY)?.snapshotRef).toBeNull();
  });

  it('the flag off takes no snapshot', async () => {
    const s = rig({ checkpointOnExecEnd: false });
    await run(s, 'echo hi');
    await settled(s);
    expect(calls(s, 'snapshot')).toHaveLength(0);
  });

  it('a provider without snapshot() takes none even with the flag on', async () => {
    const s = rig({}, { snapshot: false });
    await run(s, 'echo hi');
    await settled(s);
    expect(calls(s, 'snapshot')).toHaveLength(0);
  });

  it('works when the provider cannot delete snapshots (the old ref is left to its ttl)', async () => {
    const s = rig({}, { deleteSnapshot: false });
    await run(s, 'echo 1 > a.txt');
    await settled(s);
    await run(s, 'echo 2 > a.txt');
    await settled(s);
    expect(s.fake.control.snapshotRefs()).toHaveLength(2);
    expect(s.ledger.events(KEY).filter((e) => e.kind === 'checkpoint' && e.ok)).toHaveLength(2);
  });

  it('hibernate deletes the superseded checkpoint when it makes a new ref', async () => {
    const s = rig();
    await run(s, 'echo hi > a.txt');
    await settled(s);
    const before = s.ledger.getByKey(KEY)?.snapshotRef;
    // A provider whose hibernate returns its own snapshot ref (Modal's image).
    const hib = s.fake.hibernate;
    s.fake.hibernate = async (h, mode) => {
      const r = await hib(h, mode);
      return { ...r, handle: { ...r.handle, snapshotRef: 'hib-ref' } };
    };
    await s.manager.hibernate(KEY, 'test');
    expect(s.ledger.getByKey(KEY)?.snapshotRef).toBe('hib-ref');
    expect(calls(s, 'deleteSnapshot').map((c) => c.args[0])).toEqual([before]);
  });

  /** Hold every snapshot() until `release()`; the ref is still made by the fake. */
  function slowSnapshot(s: Rig) {
    const real = s.fake.snapshot?.bind(s.fake);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started: () => void = () => undefined;
    const begun = new Promise<void>((r) => {
      started = r;
    });
    // The manager binds `snapshot` at construction, so it gets a provider that already holds the gate.
    const gated = Object.create(s.fake, {
      snapshot: {
        value: async (h: SandboxHandle, ttl: number | null) => {
          started();
          await gate;
          if (!real) throw new Error('no snapshot');
          return real(h, ttl);
        },
      },
    });
    s.manager = new SandboxLifecycleManager({
      provider: gated,
      ledger: s.ledger,
      spec: BASE_SPEC,
      processHolder: 'process:1:boot',
      clock: s.c.fn,
      checkpointOnExecEnd: true,
    });
    return { release, begun };
  }

  it('a box lost mid-flight: the new ref is not recorded and is deleted', async () => {
    const s = rig();
    const slow = slowSnapshot(s);
    await run(s, 'echo hi > a.txt');
    await slow.begun;
    s.manager.markLost(KEY, 'test');
    slow.release();
    await settled(s);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.ledger.getByKey(KEY)?.snapshotRef ?? null).toBeNull();
    expect(s.fake.control.snapshotRefs()).toHaveLength(0);
    expect(calls(s, 'deleteSnapshot')).toHaveLength(1);
    const ev = s.ledger.events(KEY).find((e) => e.kind === 'checkpoint');
    expect(ev).toMatchObject({ ok: false, detail: 'superseded' });
  });

  it('a box recreated mid-flight: the new ref is dropped, the old checkpoint is kept', async () => {
    const s = rig();
    await run(s, 'echo 1 > a.txt');
    await settled(s);
    const kept = s.ledger.getByKey(KEY)?.snapshotRef;
    const slow = slowSnapshot(s);
    await run(s, 'echo 2 > a.txt');
    await slow.begun;
    s.ledger.patch(KEY, { providerSandboxId: 'recreated-box' });
    slow.release();
    await settled(s);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.ledger.getByKey(KEY)?.snapshotRef).toBe(kept);
    expect(calls(s, 'deleteSnapshot')).toHaveLength(1);
    expect(calls(s, 'deleteSnapshot')[0]?.args[0]).not.toBe(kept);
    const evs = s.ledger.events(KEY).filter((e) => e.kind === 'checkpoint');
    expect(evs.at(-1)).toMatchObject({ ok: false, detail: 'superseded' });
  });

  it('after() resolves when the port throws', async () => {
    const warns: string[] = [];
    const logger = { warn: (m: string) => warns.push(m) } as unknown as Logger;
    const row = {
      state: 'running',
      providerSandboxId: 'b1',
      snapshotRef: null,
    } as unknown as ReturnType<ConstructorParameters<typeof ExecEndCheckpoints>[0]['row']>;
    let dropped = 0;
    const cp = new ExecEndCheckpoints({
      row: () => row,
      snapshot: async () => ({ snapshotRef: 'r1', expiresAt: null }),
      ttlMs: null,
      record: () => {
        throw new Error('ledger closed');
      },
      drop: async () => {
        dropped++;
        return true;
      },
      event: () => {
        throw new Error('ledger busy');
      },
      clock: () => 0,
      logger,
    });
    await expect(cp.after('k')).resolves.toBeUndefined();
    expect(dropped).toBe(1);
    expect(warns.length).toBeGreaterThan(0);
  });
});
