import {
  MissionsListOutputSchema,
  MissionsLiveOutputSchema,
  MissionsStateChangeOutputSchema,
} from '@ethosagent/web-contracts';
import { describe, expect, it } from 'vitest';
import { charterYaml, SAME, useMissionsRpc } from './missions-rpc-fixtures';

// plan missions Task 5.5: the mobile remote (and any API key) may read missions and make the four
// narrow taps. Enforcer of "a key without the `missions:read` scope gets 403": SCOPE_MAP.missions
// in middleware/dual-auth.ts (`verifyBearer`). Enforcer of "a key cannot widen or save a charter":
// the same map marks `charterSave` COOKIE_ONLY, and `requireAdminSession` in rpc/missions.ts repeats
// it in the handler. Drift: __tests__/middleware/scope-map-drift.test.ts.

describe('missions RPC over a bearer API key', () => {
  const h = useMissionsRpc();

  const keyWith = async (scopes: string[]): Promise<Record<string, string>> => {
    const { secret } = await h.apiKeys.create({ name: 'phone', scopes });
    return { authorization: `Bearer ${secret}`, ...SAME };
  };

  it('a key without the missions scope gets 403 on missions.list', async () => {
    await h.seedMission();
    await h.boot();
    const res = await h.call(
      'missions/list',
      {},
      await keyWith(['sessions:read', 'personalities:read']),
    );
    expect(res.status).toBe(403);
  });

  it('a key with missions:read lists missions and the status is the rendered sentence', async () => {
    await h.seedMission();
    await h.boot();
    const res = await h.call('missions/list', {}, await keyWith(['missions:read']));
    expect(res.status).toBe(200);
    const out = await h.bodyAs(res, MissionsListOutputSchema);
    expect(out.missions.map((m) => m.id)).toEqual(['m1']);
    expect(out.missions[0]?.status.sentence.length).toBeGreaterThan(0);
  });

  it('missions:read reads the live view over RPC and over /sse/missions/:id/live (plan B2)', async () => {
    await h.seedMission();
    await h.boot();
    const reader = await keyWith(['missions:read']);
    const rpc = await h.call('missions/live', { id: 'm1' }, reader);
    expect(rpc.status).toBe(200);
    const live = await h.bodyAs(rpc, MissionsLiveOutputSchema);
    expect(live.missionId).toBe('m1');
    expect(live.now.sentence.length).toBeGreaterThan(0);
    const abort = new AbortController();
    const sse = await h.get('/sse/missions/m1/live', reader, abort.signal);
    expect(sse.status).toBe(200);
    abort.abort();
    await sse.body?.cancel().catch(() => undefined);
    const other = await keyWith(['sessions:read']);
    expect((await h.get('/sse/missions/m1/live', other)).status).toBe(403);
    expect((await h.call('missions/live', { id: 'm1' }, other)).status).toBe(403);
    expect((await h.call('missions/live', { id: 'nope' }, reader)).status).toBe(404);
  });

  it('missions:read does not allow a write; missions:write does', async () => {
    await h.seedMission();
    await h.boot();
    const readOnly = await keyWith(['missions:read']);
    expect((await h.call('missions/pause', { id: 'm1' }, readOnly)).status).toBe(403);
    const writer = await keyWith(['missions:write']);
    const paused = await h.call('missions/pause', { id: 'm1' }, writer);
    expect(paused.status).toBe(200);
    expect((await h.bodyAs(paused, MissionsStateChangeOutputSchema)).mission.state).toBe('paused');
    const resumed = await h.call('missions/resume', { id: 'm1' }, writer);
    expect((await h.bodyAs(resumed, MissionsStateChangeOutputSchema)).mission.state).toBe('active');
  });

  it('a key with both missions scopes cannot call missions.charterSave', async () => {
    await h.seedMission();
    await h.boot();
    const both = await keyWith(['missions:read', 'missions:write']);
    const res = await h.call('missions/charterSave', { id: 'm1', yaml: charterYaml() }, both);
    expect(res.status).toBe(403);
  });

  it.each([
    ['missions/activate', { id: 'm1', expectedCharterSha256: 'x' }],
    ['missions/stop', { id: 'm1' }],
    ['missions/promote', { id: 'm1' }],
    ['missions/settings', undefined],
  ])('a key with both missions scopes cannot call %s', async (path, input) => {
    await h.seedMission();
    await h.boot();
    const both = await keyWith(['missions:read', 'missions:write']);
    expect((await h.call(path, input, both)).status).toBe(403);
  });
});
