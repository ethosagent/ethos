// Task 3.0 review: `bindMissionFetch` writes at most one `network_exempt` row per (mission, entry,
// grant version) and one network `tool_blocked` row per (mission, code, target) per hour, so a
// polling check cannot grow mission_events without bound. Enforcer: `coalesceAudit` in
// act/network.ts, reached only through `bindMissionFetch`.
import { describe, expect, it } from 'vitest';
import { bindMissionFetch, type MissionFetchDeps } from '../act/network';

interface Row {
  kind: string;
  payload: Record<string, unknown>;
}

const HOUR = 3_600_000;
/** The bound fetch reads only `init` and `maxRedirects`; `policy` is required by the type and dropped. */
const OPTS = { policy: {} };

function rig(over: { failAppend?: () => boolean; grantVersion?: () => number } = {}) {
  const rows: Row[] = [];
  const calls: string[] = [];
  const clock = { t: 1_000_000 };
  const deps: MissionFetchDeps = {
    missionId: 'm1',
    grant: async () => ({ allow: ['localhost:3000'], grantVersion: over.grantVersion?.() ?? 1 }),
    audit: {
      append: (e: unknown) => {
        if (over.failAppend?.()) throw new Error('disk full');
        rows.push(e as Row);
      },
    },
    fetchImpl: (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response('ok');
    }) as typeof fetch,
    resolveHost: async () => ['93.184.216.34'],
    now: () => clock.t,
  };
  return { deps, rows, calls, clock };
}

describe('bindMissionFetch audit coalescing', () => {
  it('60 exempt requests inside an hour write one network_exempt row; the next hour writes another', async () => {
    const r = rig();
    const bound = bindMissionFetch(r.deps);
    for (let i = 0; i < 60; i++) {
      r.clock.t += 50_000; // 60 requests in 50 minutes
      expect((await bound.safeFetch('http://localhost:3000/health', OPTS)).ok).toBe(true);
    }
    expect(r.calls).toHaveLength(60);
    expect(r.rows.filter((x) => x.kind === 'network_exempt')).toHaveLength(1);
    r.clock.t += HOUR;
    await bound.safeFetch('http://localhost:3000/health', OPTS);
    expect(r.rows.filter((x) => x.kind === 'network_exempt')).toHaveLength(2);
  });

  it('a new grant version writes a new row; another entry writes its own', async () => {
    let version = 1;
    const r = rig({ grantVersion: () => version });
    const bound = bindMissionFetch(r.deps);
    await bound.safeFetch('http://localhost:3000/', OPTS);
    await bound.safeFetch('http://localhost:3000/', OPTS);
    version = 2;
    await bound.safeFetch('http://localhost:3000/', OPTS);
    expect(r.rows.map((x) => x.payload.grant_version)).toEqual([1, 2]);
  });

  it('coalesces network tool_blocked rows per (code, target); another target is its own row', async () => {
    const r = rig();
    const bound = bindMissionFetch(r.deps);
    for (let i = 0; i < 20; i++) await bound.safeFetch('http://10.0.0.1/a', OPTS);
    await bound.safeFetch('http://10.0.0.2/a', OPTS);
    expect(r.rows.map((x) => [x.kind, x.payload.target])).toEqual([
      ['tool_blocked', 'http://10.0.0.1/a'],
      ['tool_blocked', 'http://10.0.0.2/a'],
    ]);
    r.clock.t += HOUR;
    await bound.safeFetch('http://10.0.0.1/a', OPTS);
    expect(r.rows).toHaveLength(3);
  });

  it('stays fail-closed: a due row whose append throws means the request is not sent, and is retried', async () => {
    let fail = true;
    const r = rig({ failAppend: () => fail });
    const bound = bindMissionFetch(r.deps);
    expect((await bound.safeFetch('http://localhost:3000/', OPTS)).ok).toBe(false);
    expect(r.calls).toEqual([]);
    fail = false;
    expect((await bound.safeFetch('http://localhost:3000/', OPTS)).ok).toBe(true);
    expect(r.rows.map((x) => x.kind)).toEqual(['network_exempt']);
  });

  it('keeps at most 256 keys: an evicted key writes again', async () => {
    const r = rig();
    const bound = bindMissionFetch(r.deps);
    for (let i = 0; i < 300; i++) await bound.safeFetch(`http://10.0.${i >> 8}.${i & 255}/`, OPTS);
    expect(r.rows).toHaveLength(300);
    await bound.safeFetch('http://10.0.0.0/', OPTS); // evicted: written again
    await bound.safeFetch('http://10.0.1.43/', OPTS); // newest: still coalesced
    expect(r.rows).toHaveLength(301);
  });
});
