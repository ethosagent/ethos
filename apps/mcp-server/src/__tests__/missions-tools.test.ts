import { describe, expect, it, type Mock, vi } from 'vitest';
import type { MissionsClientPort } from '../missions-port';
import { callMissionTool, missionToolDefs, OWNER_SURFACE_REQUIRED } from '../tools/missions';

// plan missions Task 5.5: the MCP rows. Enforcers: tools/missions.ts (`callMissionTool`).

function fakePort(): { [K in keyof MissionsClientPort]: Mock<MissionsClientPort[K]> } {
  return {
    list: vi.fn<MissionsClientPort['list']>(async () => []),
    get: vi.fn<MissionsClientPort['get']>(async () => null),
    answer: vi.fn<MissionsClientPort['answer']>(async () => ({ ok: true, kind: 'answered' })),
    pause: vi.fn<MissionsClientPort['pause']>(async () => ({ ok: true, state: 'paused' })),
    resume: vi.fn<MissionsClientPort['resume']>(async () => ({ ok: true, state: 'active' })),
    undo: vi.fn<MissionsClientPort['undo']>(async () => ({ ok: true })),
    createDraft: vi.fn<MissionsClientPort['createDraft']>(async () => ({
      ok: true,
      id: 'm9',
      state: 'draft',
    })),
  };
}

describe('MCP mission tools', () => {
  it('widen is refused with owner_surface_required and reaches no port method', async () => {
    const port = fakePort();
    const out = await callMissionTool(port, 'mission_widen', { mission_id: 'm1' });
    expect(out.isError).toBe(true);
    expect(out.content[0]?.text.startsWith(`${OWNER_SURFACE_REQUIRED}:`)).toBe(true);
    for (const fn of Object.values(port)) expect(fn).not.toHaveBeenCalled();
  });

  it('create returns a draft and saves nothing else', async () => {
    const port = fakePort();
    const out = await callMissionTool(port, 'mission_create', { charter_yaml: 'id: m9' });
    expect(out.content[0]?.text).toContain('"state": "draft"');
    expect(port.createDraft).toHaveBeenCalledWith('id: m9');
    expect(port.resume).not.toHaveBeenCalled();
  });

  it('skip and pause call the port', async () => {
    const port = fakePort();
    await callMissionTool(port, 'mission_answer', { question_id: 'q2', option: 'skip' });
    await callMissionTool(port, 'mission_pause', { mission_id: 'm1' });
    expect(port.answer.mock.calls).toEqual([['q2', 'skip']]);
    expect(port.pause).toHaveBeenCalledWith('m1', undefined);
  });

  // MSN-001: resume of an owner_paused mission and undo are owner-surface verbs.
  it.each([
    ['mission_resume', { mission_id: 'm1' }],
    ['mission_undo', { action_id: 'a1' }],
  ])('%s is refused owner_surface_required and the port is not called', async (name, args) => {
    const port = fakePort();
    const out = await callMissionTool(port, name, args);
    expect(out.isError).toBe(true);
    expect(out.content[0]?.text.startsWith(`${OWNER_SURFACE_REQUIRED}:`)).toBe(true);
    expect(port.resume).not.toHaveBeenCalled();
    expect(port.undo).not.toHaveBeenCalled();
  });

  it.each([0, 1, '0', '1', '12'])(
    'a numeric option %j is refused with owner_surface_required and the port is not called',
    async (option) => {
      const port = fakePort();
      const out = await callMissionTool(port, 'mission_answer', { question_id: 'q1', option });
      expect(out.isError).toBe(true);
      expect(out.content[0]?.text.startsWith(`${OWNER_SURFACE_REQUIRED}:`)).toBe(true);
      expect(port.answer).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['empty string', ''],
    ['null', null],
    ['true', true],
    ['an array', []],
    ['a float', 1.5],
    ['a padded string', ' 1'],
    ['a signed string', '-1'],
    ['an object', {}],
    ['undefined', undefined],
  ])('an option that is %s is input_invalid', async (_label, option) => {
    const port = fakePort();
    const out = await callMissionTool(port, 'mission_answer', { question_id: 'q1', option });
    expect(out.isError).toBe(true);
    expect(out.content[0]?.text.startsWith('input_invalid:')).toBe(true);
    expect(port.answer).not.toHaveBeenCalled();
  });

  it('a port refusal is an error result with its code', async () => {
    const port = fakePort();
    port.pause.mockResolvedValue({ ok: false, code: 'bad_state', message: 'bad state' });
    const out = await callMissionTool(port, 'mission_pause', { mission_id: 'm1' });
    expect(out.isError).toBe(true);
    expect(out.content[0]?.text).toBe('bad_state: bad state');
  });

  it('no tool can widen: no def other than mission_widen mentions it, and it takes no confirm', () => {
    const names = missionToolDefs.map((d) => d.name);
    expect(names).toEqual([
      'mission_read',
      'mission_answer',
      'mission_pause',
      'mission_resume',
      'mission_undo',
      'mission_create',
      'mission_widen',
    ]);
  });
});
