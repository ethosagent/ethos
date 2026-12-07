// MSN-001: a bearer key keeps pause/resume/undo, and the runtime is told which key made the call
// (`via.keyId`) so the audit row names it. A cookie call carries no `via`. Enforcers:
// rpc/missions-via.ts (`viaOf`), services/missions.service.ts (`change`, `undo`). The harness is
// missions-rpc-fixtures.ts.

import type { MissionsRuntime } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { SAME, useMissionsRpc } from './missions-rpc-fixtures';

describe('missions RPC pause, resume and undo carry the key id', () => {
  const h = useMissionsRpc();
  const { boot, call, as } = h;

  const stub = (seen: unknown[][]): MissionsRuntime =>
    ({
      open: async () => ({ view: { getMission: (id: string) => ({ id }) } }),
      transition: async (...a: unknown[]) => {
        seen.push(['transition', ...a]);
        return { id: 'm1', state: 'active', pausedReason: null, stopReason: null };
      },
      undoAction: async (...a: unknown[]) => {
        seen.push(['undo', ...a]);
        return {
          ok: true,
          action: { id: 'a-92', class: 'undo', parentActionId: 'a-91', state: 'done' },
        };
      },
    }) as unknown as MissionsRuntime;

  it('a bearer key records via.keyId on pause, resume and undo', async () => {
    const seen: unknown[][] = [];
    await boot({ missions: stub(seen) });
    const { secret, record } = await h.apiKeys.create({
      name: 'phone',
      scopes: ['missions:write'],
    });
    const headers = { authorization: `Bearer ${secret}`, ...SAME };
    expect((await call('missions/pause', { id: 'm1' }, headers)).status).toBe(200);
    expect((await call('missions/resume', { id: 'm1' }, headers)).status).toBe(200);
    expect((await call('missions/undo', { actionId: 'a-91' }, headers)).status).toBe(200);
    const via = { keyId: record.id };
    expect(seen).toEqual([
      ['transition', 'm1', expect.anything(), 'web:admin', { via }],
      ['transition', 'm1', { state: 'active' }, 'web:admin', { via }],
      ['undo', 'a-91', 'web:admin', via],
    ]);
  });

  it('the owner cookie passes no via', async () => {
    const seen: unknown[][] = [];
    await boot({ missions: stub(seen) });
    await call('missions/resume', { id: 'm1' }, as());
    await call('missions/undo', { actionId: 'a-91' }, as());
    expect(seen).toEqual([
      ['transition', 'm1', { state: 'active' }, 'web:admin'],
      ['undo', 'a-91', 'web:admin'],
    ]);
  });
});
