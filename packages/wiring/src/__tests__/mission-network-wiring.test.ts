// Task 3.0 (plan D22): `missionFetch` bound per mission in wiring (compose-missions-network.ts) and
// handed to the goal verifier through the late-bound binding (mission-act-binding.ts). The fetch
// itself is pinned by extensions/mission-runner/src/__tests__/mission-network-allow.test.ts; every
// request here is refused before a socket opens, or goes to a loopback server this file starts.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DefaultHookRegistry } from '@ethosagent/core';
import type { GuardResult } from '@ethosagent/mission-runner';
import type { BacklogItem, Mission, MissionCharter } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import type { MissionActRuntime } from '../compose-missions-act';
import { createMissionNetwork } from '../compose-missions-network';
import { createMissionActBinding } from '../mission-act-binding';

interface Row {
  kind: string;
  missionId: string;
  payload: Record<string, unknown>;
}

function rig(opts: { allow?: string[]; guard?: GuardResult; item?: { missionId: string } | null }) {
  const rows: Row[] = [];
  const checked: string[] = [];
  const ok: GuardResult = {
    ok: true,
    mission: { id: 'm1', grantVersion: 3 } as Mission,
    charter: {
      grant: opts.allow ? { network: { allow: opts.allow } } : {},
    } as unknown as MissionCharter,
  };
  const item = opts.item === undefined ? { missionId: 'm1' } : opts.item;
  const network = createMissionNetwork({
    built: () => ({
      view: { findBacklogByGoalId: () => item as BacklogItem | null },
      audit: {
        append: (e) => {
          rows.push(e as unknown as Row);
          return e as never;
        },
      },
      guard: {
        check: async (missionId) => {
          checked.push(missionId);
          return opts.guard ?? ok;
        },
      },
    }),
  });
  return { network, rows, checked };
}

const POLICY = { policy: { allow_private_urls: true } };

describe('createMissionNetwork', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
  });
  async function listen(): Promise<number> {
    const server = createServer((_req, res) => res.end('up'));
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    return (server.address() as AddressInfo).port;
  }

  it('a mission goal reaches a port the charter lists, audited with the grant version', async () => {
    const port = await listen();
    const r = rig({ allow: [`127.0.0.1:${port}`] });
    const fetchFn = r.network.httpFetchFor({ id: 'g1', origin: 'mission:m1' });
    const res = await fetchFn?.(`http://127.0.0.1:${port}/health`, POLICY);
    expect(res?.ok).toBe(true);
    expect(r.checked).toEqual(['m1']);
    expect(r.rows).toEqual([
      expect.objectContaining({
        kind: 'network_exempt',
        missionId: 'm1',
        payload: {
          url: `http://127.0.0.1:${port}/health`,
          entry: `127.0.0.1:${port}`,
          grant_version: 3,
          hop: 0,
        },
      }),
    ]);
    // The watcher shape of the same mission reaches it too.
    const viaFetch = await r.network.fetchFor('m1').fetch(`http://127.0.0.1:${port}/`);
    expect(await viaFetch.text()).toBe('up');
  });

  it("a check's allowPrivateNetwork opens nothing on a mission goal", async () => {
    const port = await listen();
    const r = rig({ allow: ['localhost:3000'] });
    const fetchFn = r.network.httpFetchFor({ id: 'g1', origin: 'mission:m1' });
    for (const url of [
      `http://127.0.0.1:${port}/`,
      'http://10.0.0.1/',
      'http://169.254.169.254/',
    ]) {
      expect((await fetchFn?.(url, POLICY))?.ok, url).toBe(false);
    }
    expect(r.rows.map((x) => [x.kind, x.payload.gate])).toEqual([
      ['tool_blocked', 'network'],
      ['tool_blocked', 'network'],
      ['tool_blocked', 'network'],
    ]);
  });

  it('a mission the guard refuses fetches nothing, public hosts included', async () => {
    const port = await listen();
    const r = rig({ allow: [`127.0.0.1:${port}`], guard: { ok: false, code: 'mission_paused' } });
    for (const url of [`http://127.0.0.1:${port}/`, 'https://example.com/']) {
      const res = await r.network.fetchFor('m1').safeFetch(url, POLICY);
      expect(res.ok, url).toBe(false);
    }
    // One binding per mission, so the second refusal of the same code is coalesced only per target.
    expect(r.rows.map((x) => [x.kind, x.payload.code])).toEqual([
      ['tool_blocked', 'mission_not_active'],
      ['tool_blocked', 'mission_not_active'],
    ]);
  });

  it('reuses one binding per mission, so a polling check writes one network_exempt row', async () => {
    const port = await listen();
    const r = rig({ allow: [`127.0.0.1:${port}`] });
    expect(r.network.fetchFor('m1')).toBe(r.network.fetchFor('m1'));
    const fetchFn = r.network.httpFetchFor({ id: 'g1', origin: 'mission:m1' });
    for (let i = 0; i < 5; i++) await fetchFn?.(`http://127.0.0.1:${port}/health`, POLICY);
    expect(r.rows.filter((x) => x.kind === 'network_exempt')).toHaveLength(1);
  });

  it('a goal that is not a mission goal gets null (the plain safeFetch)', () => {
    const r = rig({});
    expect(r.network.httpFetchFor({ id: 'g1', origin: 'web' })).toBeNull();
    expect(r.network.httpFetchFor({ id: 'g1', origin: 'cli' })).toBeNull();
  });

  it("a mission-origin goal with no backlog item, or another mission's, is refused outright", async () => {
    for (const item of [null, { missionId: 'm2' }]) {
      const r = rig({ allow: ['localhost:3000'], item });
      const fetchFn = r.network.httpFetchFor({ id: 'g1', origin: 'mission:m1' });
      const res = await fetchFn?.('https://example.com/', POLICY);
      expect(res).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/^mission_unresolved/),
      });
      expect(r.checked).toEqual([]);
    }
  });
});

describe('MissionActBinding.httpFetchFor', () => {
  const sandbox = { managerFor: () => ({}) as never };

  it('null for a plain goal; a mission goal is refused until bound, then served by the runtime', async () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    expect(b.httpFetchFor({ id: 'g1', origin: 'web' })).toBeNull();
    const fetchFn = b.httpFetchFor({ id: 'g1', origin: 'mission:m1' });
    expect(await fetchFn?.('https://example.com/', POLICY)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^mission_act_unbound/),
    });
    const r = rig({ allow: [] });
    b.bind({ network: r.network } as unknown as MissionActRuntime, undefined);
    // The fetch handed out before the bind now runs the mission path: private stays refused.
    expect(await fetchFn?.('http://10.0.0.1/', POLICY)).toMatchObject({ ok: false });
    expect(r.rows.map((x) => x.kind)).toEqual(['tool_blocked']);
  });
});
