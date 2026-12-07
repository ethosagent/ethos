// Task 4.7c/4.7d: the wake drain, shutdown and cap cases. A timed-out or aborted woken turn keeps
// its slot and its hold until its tail ends, late spend is recorded, and the default process-wide
// cap fills a freed slot. The rig is shared with compose-missions-wake-drain.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { createMissionStateMachine } from '../../../../extensions/mission-runner/src/state-machine';
import { MAX_CONCURRENT_WAKE_TURNS } from '../compose-missions-wake-drain';
import { eventWake, gated, rig } from './compose-missions-wake-drain-rig';

describe('wake drain: shutdown and a timed-out turn', () => {
  /** Explicit gates, no real sleeps: the tests wait on events, never on a clock. */
  const gate = () => {
    let open: () => void = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  };
  const untilAborted = (signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', () => resolve(), { once: true });
    });
  const macrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

  it('dispose waits for a woken turn whose tail runs after the abort', async () => {
    const ac = new AbortController();
    const tail = gate();
    let tailDone = false;
    const r = rig({
      signal: ac.signal,
      script: (input) =>
        (async function* () {
          await untilAborted(input.abortSignal);
          await tail.opened; // the turn tail (flush, compaction) after the abort
          tailDone = true;
          yield { type: 'done' };
        })(),
    });
    await r.queue.enqueue(eventWake());
    await r.start();
    await vi.waitFor(() => expect(r.turns).toHaveLength(1));
    ac.abort(); // dispose
    let waited = false;
    const disposed = Promise.all(r.tracked).then(() => {
      waited = true;
    }); // what `dispose` awaits
    await macrotask();
    await macrotask();
    expect(waited).toBe(false); // the tail has not ended, so dispose is still waiting
    tail.open();
    await disposed;
    expect(tailDone).toBe(true);
    // Aborted: settled at no less than the hold, never released.
    expect(r.store.getReservation('wake:w1')).toMatchObject({ state: 'spent' });
  });

  it('records spend above the reserve that a timed-out turn reports after its hold was settled', async () => {
    const late = gate();
    const r = rig({
      timeoutMs: 1,
      abortGraceMs: 1,
      script: () =>
        (async function* () {
          await late.opened; // ignores the abort until the test lets it end
          yield { type: 'usage', estimatedCostUsd: 3 };
          yield { type: 'done' };
        })(),
    });
    await r.queue.enqueue(eventWake());
    await r.start();
    // Timed out and past the grace: the hold is settled at the reserve ($1) while the turn lives.
    await vi.waitFor(() =>
      expect(r.store.getReservation('wake:w1')).toMatchObject({ state: 'spent', spentUsd: 1 }),
    );
    late.open(); // the abandoned drain ends with $3 spent
    await vi.waitFor(() => {
      const codes = r.store
        .listEvents('m1')
        .map((e) => (JSON.parse(e.payloadJson) as { code?: string }).code);
      expect(codes).toContain('budget_overspent');
    });
  });
});

describe('wake drain: the default cap with three missions', () => {
  it('claims no more wakes while the default MAX_CONCURRENT_WAKE_TURNS (2) are running, then fills the freed slot', async () => {
    const g = gated();
    const r = rig({ script: g.script }); // default cap
    const { machine } = createMissionStateMachine({ store: r.store, audit: r.audit });
    r.store.insertMission({
      id: 'm3',
      personalityId: 'engineer',
      title: 'm3',
      charterPath: 'missions/m3/charter.yaml',
      charterSha256: 'a'.repeat(64),
      level: 1,
      mode: 'standard',
      traceId: 'trace-m3',
    });
    machine.transition(
      'm3',
      { state: 'active', expectedCharterSha256: 'a'.repeat(64) },
      'web:admin',
    );
    await r.queue.enqueue(eventWake('a'));
    await r.queue.enqueue({ ...eventWake('b'), missionId: 'm2', eventRef: 'git:ci_failed:b2' });
    await r.queue.enqueue({ ...eventWake('c'), missionId: 'm3', eventRef: 'git:ci_failed:c3' });
    await r.start();
    expect(r.turns).toHaveLength(MAX_CONCURRENT_WAKE_TURNS); // two of three
    await r.start(); // at the cap: claims nothing
    expect(r.turns).toHaveLength(2);
    expect((await r.queue.pending('m3')).map((w) => w.wakeupId)).toEqual(['w3']);
    g.gates[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await r.start(); // one slot is free again: the third mission runs
    expect(r.turns).toHaveLength(3);
    for (const open of g.gates) open();
    await r.drain.idle();
  });
});
