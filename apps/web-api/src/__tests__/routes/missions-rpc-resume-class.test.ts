// `missions/resumeClass` (plan missions Task 3.3 review, B1): the owner lifts the circuit breaker's pause on
// one action class as `web:admin`, never as an actor the body names. The harness is missions-rpc-fixtures.ts.

import { MissionsResumeClassOutputSchema } from '@ethosagent/web-contracts';
import type { MissionsRuntime } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { SAME, useMissionsRpc } from './missions-rpc-fixtures';

describe('missions RPC resumeClass', () => {
  const h = useMissionsRpc();
  const { boot, call, as, bodyAs, errorOf } = h;

  const withResume = (resume: (...a: unknown[]) => Promise<unknown>): MissionsRuntime =>
    ({ resumeClass: resume }) as unknown as MissionsRuntime;

  it('an owner resumes a paused class from the web RPC, as web:admin', async () => {
    const calls: unknown[][] = [];
    await boot({
      missions: withResume(async (...a) => {
        calls.push(a);
        return { ok: true };
      }),
    });
    const res = await call('missions/resumeClass', { id: 'm1', class: 'deploy' }, as());
    expect(res.status).toBe(200);
    expect(await bodyAs(res, MissionsResumeClassOutputSchema)).toEqual({
      id: 'm1',
      class: 'deploy',
      resumed: true,
    });
    expect(calls).toEqual([['m1', 'deploy', 'web:admin']]);
  });

  it('a class that is not paused is 409 not_paused; the other refusals are 403, 404 and a 5xx when busy', async () => {
    await boot({ missions: withResume(async () => ({ ok: false, code: 'not_paused' })) });
    const conflict = await call('missions/resumeClass', { id: 'm1', class: 'deploy' }, as());
    expect(conflict.status).toBe(409);
    const err = await errorOf(conflict);
    expect(err.code).toBe('CONFLICT');
    expect(err.data?.reason).toBe('not_paused');
    await boot({ missions: withResume(async () => ({ ok: false, code: 'owner_required' })) });
    expect((await call('missions/resumeClass', { id: 'm1', class: 'x' }, as())).status).toBe(403);
    await boot({ missions: withResume(async () => ({ ok: false, code: 'mission_not_found' })) });
    expect((await call('missions/resumeClass', { id: 'zz', class: 'x' }, as())).status).toBe(404);
    await boot({ missions: withResume(async () => null) });
    expect(
      (await call('missions/resumeClass', { id: 'm1', class: 'x' }, as())).status,
    ).toBeGreaterThanOrEqual(500);
  });

  it('a non-owner web session (a bearer key) is refused 403 and an actor in the body is refused 400', async () => {
    const calls: unknown[] = [];
    await boot({
      missions: withResume(async (...a) => {
        calls.push(a);
        return { ok: true };
      }),
    });
    const { secret } = await h.apiKeys.create({ name: 'k', scopes: ['sessions:read'] });
    const headers = { authorization: `Bearer ${secret}`, ...SAME };
    expect(
      (await call('missions/resumeClass', { id: 'm1', class: 'deploy' }, headers)).status,
    ).toBe(403);
    const body = { id: 'm1', class: 'deploy', actor: 'owner:slack:U1' };
    expect((await call('missions/resumeClass', body, as())).status).toBe(400);
    expect(calls).toEqual([]);
  });
});
