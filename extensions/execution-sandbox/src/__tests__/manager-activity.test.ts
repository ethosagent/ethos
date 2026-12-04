// The manager records its lifecycle into the activity feed at its one choke
// point (`event()`) and in `markLost` (plan 08 Task 1.5.1), and its reader
// is the one feed every manager of a runtime shares.
import { describe, expect, it } from 'vitest';
import { ActivityFeed, type SandboxActivityEvent } from '../activity-feed';
import { collectExec, createMemoryLedger } from '../testing';
import { setup } from './manager-helpers';

const kinds = (events: SandboxActivityEvent[]) => events.map((e) => e.kind);

describe('manager → activity feed (plan 08 Task 1.5.1)', () => {
  it('create, hibernate, restore and destroy each record exactly one event matching sandbox_events', async () => {
    const { manager, ledger } = setup({ mode: 'filesystem' });
    await manager.ensureRunning('goal:a');
    await manager.hibernate('goal:a', 'idle');
    await manager.ensureRunning('goal:a');
    await manager.destroy('goal:a', 'cli');
    const feed = manager.activity.tail('goal:a', 100);
    expect(kinds(feed)).toEqual(['created', 'hibernated', 'restored', 'destroyed']);
    const rows = ledger.events('goal:a').filter((e) => e.ok);
    expect(rows.map((e) => e.kind)).toEqual(['create', 'hibernate', 'restore', 'destroy']);
    expect(feed[1]).toMatchObject({ kind: 'hibernated', performed: 'filesystem', reason: 'idle' });
    expect(feed[2]).toMatchObject({ kind: 'restored', mode: 'filesystem' });
    expect(feed[3]).toMatchObject({ kind: 'destroyed', reason: 'cli' });
    expect(feed.map((e) => e.ts)).toEqual(rows.map((e) => e.createdAt));
  });

  it("a memory restore records mode 'memory'; performed never exceeds the request", async () => {
    const { manager } = setup({ mode: 'memory' });
    await manager.ensureRunning('session:m');
    await manager.hibernate('session:m', 'idle');
    await manager.ensureRunning('session:m');
    const feed = manager.activity.tail('session:m', 10);
    expect(feed[1]).toMatchObject({ kind: 'hibernated', performed: 'memory' });
    expect(feed[2]).toMatchObject({ kind: 'restored', mode: 'memory' });

    // Bound secrets in memory force a filesystem request: the feed says filesystem.
    const s = setup({ mode: 'memory' });
    const { chunks } = await s.manager.exec(
      'session:s',
      'true',
      { env: {} },
      { secretBearing: true },
    );
    await collectExec(chunks);
    await s.manager.hibernate('session:s', 'idle');
    expect(s.manager.activity.tail('session:s', 10)[1]).toMatchObject({
      kind: 'hibernated',
      performed: 'filesystem',
    });
  });

  it('a lost workspace records exactly one lost event', async () => {
    const { manager, fake } = setup({ mode: 'filesystem' });
    const h = await manager.ensureRunning('goal:l');
    fake.control.vanish(h.providerId);
    manager.markLost('goal:l', 'gone');
    manager.markLost('goal:l', 'gone again');
    const lost = manager.activity.tail('goal:l', 10).filter((e) => e.kind === 'lost');
    expect(lost).toEqual([expect.objectContaining({ kind: 'lost', reason: 'gone' })]);
  });

  it('managers sharing one feed: one global seq; a key only gets its own provider events', async () => {
    const ledger = createMemoryLedger();
    const activity = new ActivityFeed();
    const a = setup({ mode: 'memory', name: 'fake' }, { ledger, activity });
    const b = setup({ mode: 'none', name: 'other' }, { ledger, activity });
    await a.manager.ensureRunning('goal:a');
    await b.manager.ensureRunning('goal:b');
    expect(a.manager.activity).toBe(b.manager.activity);
    expect(kinds(activity.tail('goal:a', 10))).toEqual(['created']);
    expect(kinds(activity.tail('goal:b', 10))).toEqual(['created']);
    expect(activity.tail('goal:a', 1)[0]?.seq).toBeLessThan(
      activity.tail('goal:b', 1)[0]?.seq ?? 0,
    );
    // b refuses a's key before any lifecycle step, so it records nothing for it.
    await expect(b.manager.ensureRunning('goal:a')).rejects.toThrow(/belongs to provider fake/);
    expect(kinds(activity.tail('goal:a', 10))).toEqual(['created']);
  });

  it('bufferLines is read live from the manager option', async () => {
    let lines = 5000;
    const activity = new ActivityFeed({ bufferLines: () => lines });
    const { manager } = setup({ mode: 'filesystem' }, { activity });
    for (let i = 0; i < 30; i++) {
      await manager.hibernate('goal:x', 'idle');
      await manager.ensureRunning('goal:x');
    }
    expect(manager.activity.tail('goal:x', 1000).length).toBeGreaterThan(50);
    lines = 50;
    await manager.hibernate('goal:x', 'idle');
    expect(manager.activity.tail('goal:x', 1000)).toHaveLength(50);
  });
});
