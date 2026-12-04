import { describe, expect, it } from 'vitest';
import { DesktopError } from '../errors';
import { createInputLock } from '../input-lock';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rig(opts: { takeWaitMs?: number } = {}) {
  const transitions: string[] = [];
  let t = 1000;
  const lock = createInputLock({
    now: () => (t += 10),
    takeWaitMs: opts.takeWaitMs ?? 5000,
    onTransition: (from, to) => transitions.push(`${from}>${to}`),
  });
  return { lock, transitions };
}

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('InputLock', () => {
  it('an agent op holds the mutex: ops run strictly one at a time, in order', async () => {
    const { lock } = rig();
    const order: string[] = [];
    const gate = deferred();
    const a = lock.withAgent(
      async () => {
        order.push('a:start');
        await gate.promise;
        order.push('a:end');
      },
      { waitMs: 1000 },
    );
    const b = lock.withAgent(async () => void order.push('b'), { waitMs: 1000 });
    await sleep(10);
    expect(order).toEqual(['a:start']);
    expect(lock.state).toBe('agent');
    gate.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(['a:start', 'a:end', 'b']);
    expect(lock.state).toBe('idle');
  });

  it('takeHuman waits for the in-flight op, then the lock is human:v1', async () => {
    const { lock } = rig();
    const gate = deferred();
    const op = lock.withAgent(() => gate.promise, { waitMs: 1000 });
    let taken = false;
    const take = lock.takeHuman('v1').then(() => {
      taken = true;
    });
    await sleep(15);
    expect(taken).toBe(false);
    gate.resolve();
    await Promise.all([op, take]);
    expect(lock.state).toBe('human:v1');
  });

  it('takeHuman stops waiting for a stuck op after takeWaitMs', async () => {
    const { lock } = rig({ takeWaitMs: 20 });
    const gate = deferred();
    const op = lock.withAgent(() => gate.promise, { waitMs: 1000 });
    await lock.takeHuman('v1');
    expect(lock.state).toBe('human:v1');
    gate.resolve();
    await op;
    expect(lock.state).toBe('human:v1');
  });

  it('a second takeHuman from another viewer gets lock_held; the same viewer is idempotent', async () => {
    const { lock } = rig();
    await lock.takeHuman('v1');
    await lock.takeHuman('v1');
    const err = await lock.takeHuman('v2').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopError);
    expect(err instanceof DesktopError ? err.desktopCode : undefined).toBe('lock_held');
    expect(lock.state).toBe('human:v1');
  });

  it('an agent call during human control waits and resumes on hand-back', async () => {
    const { lock } = rig();
    await lock.takeHuman('v1');
    let ran = false;
    const p = lock.withAgent(
      async () => {
        ran = true;
        return 'done';
      },
      { waitMs: 1000 },
    );
    await sleep(15);
    expect(ran).toBe(false);
    lock.handBack('v1');
    await expect(p).resolves.toBe('done');
    expect(lock.state).toBe('idle');
  });

  it('handBack by a viewer that does not hold the lock is refused', async () => {
    const { lock } = rig();
    await lock.takeHuman('v1');
    expect(() => lock.handBack('v2')).toThrowError(DesktopError);
    expect(lock.state).toBe('human:v1');
  });

  it('the wait times out at waitMs and returns the lock to the agent', async () => {
    const { lock, transitions } = rig();
    await lock.takeHuman('v1');
    const result = await lock.withAgent(async () => 'ok', { waitMs: 25 });
    expect(result).toBe('ok');
    expect(lock.state).toBe('idle');
    expect(transitions).toEqual(['idle>human:v1', 'human:v1>idle', 'idle>agent', 'agent>idle']);
  });

  it('each human hold gets a fresh wait: a second takeover is not cut short by the first hold clock', async () => {
    const lock = createInputLock();
    await lock.takeHuman('v1');
    let done = false;
    const op = lock
      .withAgent(async () => 'ran', { waitMs: 100 })
      .then((r) => {
        done = true;
        return r;
      });
    await sleep(70);
    lock.handBack('v1');
    await lock.takeHuman('v2');
    await sleep(70);
    expect(done).toBe(false);
    expect(lock.state).toBe('human:v2');
    lock.handBack('v2');
    await expect(op).resolves.toBe('ran');
  });

  it('abort during the wait rejects and leaves the lock unchanged', async () => {
    const { lock } = rig();
    await lock.takeHuman('v1');
    const ac = new AbortController();
    const p = lock.withAgent(async () => 'x', { waitMs: 1000, signal: ac.signal });
    await sleep(10);
    ac.abort();
    const err = await p.catch((e: unknown) => e);
    expect(err instanceof DesktopError ? err.desktopCode : undefined).toBe('aborted');
    expect(lock.state).toBe('human:v1');
  });

  it('an already-aborted signal never runs the op', async () => {
    const { lock } = rig();
    const ac = new AbortController();
    ac.abort();
    let ran = false;
    const err = await lock
      .withAgent(
        async () => {
          ran = true;
        },
        { waitMs: 1000, signal: ac.signal },
      )
      .catch((e: unknown) => e);
    expect(err instanceof DesktopError ? err.desktopCode : undefined).toBe('aborted');
    expect(ran).toBe(false);
  });

  it('every transition calls onTransition exactly once', async () => {
    const { lock, transitions } = rig();
    await lock.withAgent(async () => undefined, { waitMs: 100 });
    await lock.takeHuman('v1');
    lock.handBack('v1');
    expect(transitions).toEqual(['idle>agent', 'agent>idle', 'idle>human:v1', 'human:v1>idle']);
  });

  it('records the human span and hands it out once', async () => {
    const { lock } = rig();
    await lock.takeHuman('v1');
    lock.handBack('v1');
    const span = lock.takeHumanSpan();
    expect(span?.viewerId).toBe('v1');
    expect(span && span.to > span.from).toBe(true);
    expect(lock.takeHumanSpan()).toBeUndefined();
  });
});
