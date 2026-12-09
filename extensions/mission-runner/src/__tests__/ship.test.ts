// Task 3.2: the canary window, the health probe and the automatic rollback. Enforcer: `runCanary`
// and `watchCanary` (act/ship.ts). The probe goes through `bindMissionFetch` (Task 3.0), so the
// loopback exemption, the audit row and the `mission_not_active` refusal are the real ones. No real
// sleeps: the timer is a fake whose timers are fired by `drive`.
import { describe, expect, it } from 'vitest';
import { type BoundMissionFetch, bindMissionFetch, type MissionFetchDeps } from '../act/network';
import {
  type CanaryConfig,
  canaryConfigFromCharter,
  runCanary,
  type ShipDeps,
  type ShipTimer,
  watchCanary,
} from '../act/ship';
import { validateCharter } from '../charter';
import { charterDoc } from './fixtures';

const URL_OK = 'http://localhost:3000/api/health';
const CONFIG: CanaryConfig = {
  healthUrl: URL_OK,
  windowMs: 60_000,
  intervalMs: 10_000,
  probeTimeoutMs: 5_000,
};

function fakeTimer() {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const timer: ShipTimer & { fireNext(): boolean; start: number } = {
    start: now,
    now: () => now,
    after(ms, fn) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return () => void timers.delete(id);
    },
    fireNext() {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (next === undefined) return false;
      timers.delete(next[0]);
      now = Math.max(now, next[1].at);
      next[1].fn();
      return true;
    },
  };
  return timer;
}

/** Runs `p` to completion, firing the earliest fake timer each time the code under test is waiting. */
async function drive<T>(p: Promise<T>, timer: { fireNext(): boolean }): Promise<T> {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  while (!done) {
    await new Promise((r) => setImmediate(r));
    if (!done) timer.fireNext();
  }
  return p;
}

interface Row {
  kind: string;
  payload: Record<string, unknown>;
}

function rig(
  opts: { respond?: (n: number) => Response | Promise<Response>; allow?: string[] | null } = {},
) {
  const rows: Row[] = [];
  const calls: string[] = [];
  let n = 0;
  const deps: MissionFetchDeps = {
    missionId: 'm1',
    grant: async () =>
      opts.allow === null ? null : { allow: opts.allow ?? ['localhost:3000'], grantVersion: 1 },
    audit: {
      append: (e: unknown) => void rows.push(e as Row),
    } as unknown as MissionFetchDeps['audit'],
    fetchImpl: (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      n += 1;
      return opts.respond ? opts.respond(n) : new Response('ok', { status: 200 });
    }) as typeof fetch,
    resolveHost: async () => ['127.0.0.1'],
  };
  const bound: BoundMissionFetch = bindMissionFetch(deps);
  const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const audit = {
    append: (e: { kind: string; payload?: unknown }) => {
      events.push({ kind: e.kind, payload: (e.payload ?? {}) as Record<string, unknown> });
      return {} as never;
    },
  };
  return { bound, rows, calls, events, audit };
}

describe('runCanary', () => {
  it('a healthy deploy stays healthy for the whole window, probing at the interval and at its end', async () => {
    const r = rig();
    const timer = fakeTimer();
    const v = await drive(runCanary({ config: CONFIG, fetch: r.bound.safeFetch, timer }), timer);
    expect(v).toEqual({ healthy: true, probes: 7 });
    expect(timer.now() - timer.start).toBe(CONFIG.windowMs);
  });

  it('the health probe goes through missionFetch: the loopback exemption is audited', async () => {
    const r = rig();
    const timer = fakeTimer();
    await drive(runCanary({ config: CONFIG, fetch: r.bound.safeFetch, timer }), timer);
    expect(r.calls.every((u) => u === URL_OK)).toBe(true);
    expect(r.rows.map((x) => x.kind)).toContain('network_exempt');
  });

  it('a port the grant does not allow is refused by missionFetch and counts as a failed probe', async () => {
    const r = rig({ allow: [] });
    const timer = fakeTimer();
    const v = await drive(runCanary({ config: CONFIG, fetch: r.bound.safeFetch, timer }), timer);
    expect(v).toMatchObject({ healthy: false, probes: 1 });
    expect((v as { reason: string }).reason).toMatch(/^refused:/);
    expect(r.calls).toEqual([]);
  });

  it('a mission that may not act (grant null) fails the probe', async () => {
    const r = rig({ allow: null });
    const timer = fakeTimer();
    const v = await drive(runCanary({ config: CONFIG, fetch: r.bound.safeFetch, timer }), timer);
    expect(v).toMatchObject({ healthy: false });
    expect((v as { reason: string }).reason).toContain('may not act');
  });

  it('a non-2xx answer fails at that probe, inside the window', async () => {
    const r = rig({ respond: (n) => new Response('x', { status: n >= 3 ? 503 : 200 }) });
    const timer = fakeTimer();
    const v = await drive(runCanary({ config: CONFIG, fetch: r.bound.safeFetch, timer }), timer);
    expect(v).toEqual({ healthy: false, probes: 3, reason: 'status_503', atMs: 20_000 });
  });

  it('a probe that never answers times out after probeTimeoutMs', async () => {
    const hang = (): Promise<Response> => new Promise(() => undefined);
    const r = rig({ respond: hang });
    const timer = fakeTimer();
    const v = await drive(runCanary({ config: CONFIG, fetch: r.bound.safeFetch, timer }), timer);
    expect(v).toEqual({ healthy: false, probes: 1, reason: 'timeout', atMs: 5_000 });
  });

  it('a transport error fails the probe', async () => {
    const r = rig({
      respond: () => {
        throw new TypeError('ECONNREFUSED');
      },
    });
    const timer = fakeTimer();
    const v = await drive(runCanary({ config: CONFIG, fetch: r.bound.safeFetch, timer }), timer);
    expect(v).toMatchObject({ healthy: false, probes: 1 });
  });
});

describe('watchCanary', () => {
  const base = (
    r: ReturnType<typeof rig>,
    timer: ShipTimer,
    rollback: ShipDeps['rollback'],
  ): ShipDeps => ({
    missionId: 'm1',
    deployActionId: 'act-deploy',
    config: CONFIG,
    fetch: r.bound.safeFetch,
    timer,
    audit: r.audit,
    rollback,
  });

  it('forced bad deploy rolls back within the canary window', async () => {
    const r = rig({ respond: (n) => new Response('x', { status: n >= 3 ? 500 : 200 }) });
    const timer = fakeTimer();
    const reasons: string[] = [];
    let rolledAt = 0;
    const out = await drive(
      watchCanary(
        base(r, timer, async (reason: string) => {
          reasons.push(reason);
          rolledAt = timer.now();
          return { ok: true, actionId: 'act-rb' };
        }),
      ),
      timer,
    );
    expect(out).toEqual({
      outcome: 'rolled_back',
      reason: 'status_500',
      rollbackActionId: 'act-rb',
    });
    expect(reasons).toEqual(['status_500']);
    expect(rolledAt - timer.start).toBeLessThanOrEqual(CONFIG.windowMs);
    expect(r.events.map((e) => e.payload.code)).toEqual(['canary_failed']);
    expect(r.events[0]?.kind).toBe('fyi');
    expect(r.events[0]?.payload).toMatchObject({ deployActionId: 'act-deploy', rolledBack: true });
  });

  it('a healthy deploy is never rolled back', async () => {
    const r = rig();
    const timer = fakeTimer();
    let calls = 0;
    const out = await drive(
      watchCanary(
        base(r, timer, async () => {
          calls += 1;
          return { ok: true };
        }),
      ),
      timer,
    );
    expect(out).toEqual({ outcome: 'healthy', probes: 7 });
    expect(calls).toBe(0);
    expect(r.events.map((e) => e.payload.code)).toEqual(['canary_healthy']);
  });

  it('a rollback that fails is reported, never swallowed', async () => {
    const r = rig({ respond: () => new Response('x', { status: 500 }) });
    const timer = fakeTimer();
    const out = await drive(
      watchCanary(base(r, timer, async () => ({ ok: false, error: 'docker_down' }))),
      timer,
    );
    expect(out).toEqual({ outcome: 'rollback_failed', reason: 'status_500', error: 'docker_down' });
    expect(r.events.map((e) => e.payload.code)).toEqual(['canary_failed']);
    expect(r.events[0]?.payload).toMatchObject({ rolledBack: false, error: 'docker_down' });
  });

  it('a rollback that throws is a failed rollback', async () => {
    const r = rig({ respond: () => new Response('x', { status: 500 }) });
    const timer = fakeTimer();
    const out = await drive(
      watchCanary(
        base(r, timer, async () => {
          throw new Error('boom');
        }),
      ),
      timer,
    );
    expect(out).toMatchObject({ outcome: 'rollback_failed', error: 'rollback_threw' });
  });
});

describe('canaryConfigFromCharter', () => {
  it('reads canary from the charter, defaulting the interval and the probe timeout', () => {
    expect(
      canaryConfigFromCharter({ canary: { health_url: URL_OK, window_seconds: 120 } }),
    ).toEqual({ healthUrl: URL_OK, windowMs: 120_000, intervalMs: 10_000, probeTimeoutMs: 5_000 });
    expect(
      canaryConfigFromCharter({
        canary: { health_url: URL_OK, window_seconds: 30, interval_seconds: 3 },
      }),
    ).toMatchObject({ windowMs: 30_000, intervalMs: 3_000 });
  });

  it('is null without a canary block, and for a block that does not parse', () => {
    expect(canaryConfigFromCharter({})).toBeNull();
    expect(canaryConfigFromCharter(null)).toBeNull();
    expect(
      canaryConfigFromCharter({ canary: { health_url: 'nope', window_seconds: 5 } }),
    ).toBeNull();
  });
});

describe('canary in the charter', () => {
  const doc = (canary: unknown) => charterDoc({ canary });

  it('a charter with a canary block validates and keeps it', () => {
    const r = validateCharter(doc({ health_url: URL_OK, window_seconds: 90 }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(canaryConfigFromCharter(r.charter)?.windowMs).toBe(90_000);
  });

  it.each([
    { health_url: 'ftp://x/health', window_seconds: 10 },
    { health_url: URL_OK, window_seconds: 0 },
    { health_url: URL_OK, window_seconds: 7200 },
    { health_url: URL_OK, window_seconds: 10, extra: true },
  ])('refuses a bad canary block %#', (canary) => {
    expect(validateCharter(doc(canary)).ok).toBe(false);
  });
});
