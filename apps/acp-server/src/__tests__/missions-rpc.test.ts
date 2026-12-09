import { describe, expect, it, vi } from 'vitest';
import { handleMissionsRpc, OWNER_SURFACE_REQUIRED } from '../missions';

// plan missions Task 5.5: the ACP rows. Enforcer: handleMissionsRpc in ../missions.ts.

const port = () => ({
  list: vi.fn(async () => []),
  get: vi.fn(async () => null),
  answer: vi.fn(async () => ({ ok: true as const, kind: 'answered' })),
  pause: vi.fn(async () => ({ ok: true as const, state: 'paused' })),
  resume: vi.fn(async () => ({ ok: true as const, state: 'active' })),
  undo: vi.fn(async () => ({ ok: true as const })),
  createDraft: vi.fn(async () => ({ ok: true as const, id: 'm9', state: 'draft' })),
});

describe('ACP missions methods', () => {
  it('widen is refused with owner_surface_required, with or without a port, and calls nothing', async () => {
    const p = port();
    for (const target of [p, undefined]) {
      const out = await handleMissionsRpc(target, 'missions/widen', { missionId: 'm1' });
      expect(out).toMatchObject({
        error: { message: expect.stringContaining(OWNER_SURFACE_REQUIRED) },
      });
    }
    for (const fn of Object.values(p)) expect(fn).not.toHaveBeenCalled();
  });

  it('other methods are not claimed', async () => {
    expect(await handleMissionsRpc(port(), 'prompt', {})).toBeNull();
  });

  it('create answers with a draft', async () => {
    const out = await handleMissionsRpc(port(), 'missions/create', { charterYaml: 'id: m9' });
    expect(out).toEqual({ result: { id: 'm9', state: 'draft', draft: true } });
  });

  it('skip and pause call the port', async () => {
    const p = port();
    await handleMissionsRpc(p, 'missions/answer', { questionId: 'q1', option: 'skip' });
    await handleMissionsRpc(p, 'missions/pause', { missionId: 'm1' });
    expect(p.answer.mock.calls).toEqual([['q1', 'skip']]);
    expect(p.pause).toHaveBeenCalledWith('m1', undefined);
  });

  // MSN-001: resume and undo are owner-surface verbs.
  it.each([
    ['missions/resume', { missionId: 'm1' }],
    ['missions/undo', { actionId: 'a1' }],
  ])('%s is refused owner_surface_required and the port is not called', async (method, params) => {
    const p = port();
    const out = await handleMissionsRpc(p, method, params);
    expect(out).toMatchObject({
      error: { message: expect.stringContaining(OWNER_SURFACE_REQUIRED) },
    });
    expect(p.resume).not.toHaveBeenCalled();
    expect(p.undo).not.toHaveBeenCalled();
  });

  it.each([0, 1, 7])(
    'a numeric option %j is refused with owner_surface_required and the port is not called',
    async (option) => {
      const p = port();
      const out = await handleMissionsRpc(p, 'missions/answer', { questionId: 'q1', option });
      expect(out).toMatchObject({
        error: { message: expect.stringContaining(OWNER_SURFACE_REQUIRED) },
      });
      expect(p.answer).not.toHaveBeenCalled();
    },
  );

  it('a bad answer option is invalid params', async () => {
    const out = await handleMissionsRpc(port(), 'missions/answer', {
      questionId: 'q1',
      option: 'x',
    });
    expect(out).toMatchObject({ error: { code: -32602 } });
  });

  it('without a port every method but widen says not enabled', async () => {
    expect(await handleMissionsRpc(undefined, 'missions/list', {})).toMatchObject({
      error: { message: 'Missions are not enabled' },
    });
  });
});
