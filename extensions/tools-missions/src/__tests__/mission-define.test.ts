// Task 2.5b: `mission_define` drafts a charter in chat through the charter port (D16). The real
// service's owner checks are pinned by mission-runner's charter-widening-owner.test.ts; here the
// port is a fake that answers the way the service does, and the tool's own guarantees are pinned.
import type { MissionActor, Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionDefineTool, type MissionCharterPort } from '../define';
import { BANNED, ctx } from './fixtures';

const YAML = 'id: habit-coach\ntitle: Habit coach\npersonality: coach\n';

function setup(answer: Awaited<ReturnType<MissionCharterPort['save']>>) {
  const saved: Array<Record<string, unknown>> = [];
  const charters: MissionCharterPort = {
    async save(input) {
      saved.push(input as unknown as Record<string, unknown>);
      return answer;
    },
  };
  const tool = createMissionDefineTool({
    charters,
    resolveActor: () => 'system' as MissionActor,
  }) as Tool;
  return { tool, saved };
}

describe('mission_define', () => {
  it('saves a draft, passes the actor through, never sets a confirm flag, never activates', async () => {
    const s = setup({
      ok: true,
      created: true,
      mission: { id: 'habit-coach', title: 'Habit coach', state: 'draft' },
    });
    const r = await s.tool.execute({ charter_yaml: YAML }, ctx());
    expect(r.ok && r.value).toContain('Draft saved');
    expect(s.saved).toEqual([{ yaml: YAML, actor: { id: 'system' } }]);
    expect(Object.keys(s.saved[0] ?? {}).sort()).toEqual(['actor', 'yaml']);
  });

  it.each([
    'widening_requires_owner',
    'widening_needs_confirmation',
    'owner_required',
    'reassign_needs_confirmation',
    'expected_sha_required',
  ])('%s is answered "needs owner confirmation" and nothing is claimed saved', async (code) => {
    const s = setup({ ok: false, code, message: 'x' });
    const r = await s.tool.execute({ charter_yaml: YAML }, ctx());
    expect(r).toMatchObject({ ok: false, code: 'not_available' });
    expect(!r.ok && r.error).toContain('needs owner confirmation');
    expect(JSON.stringify(r)).not.toContain('saved');
  });

  it('another refusal reports its code and message', async () => {
    const s = setup({ ok: false, code: 'invalid_id', message: 'id must be lowercase' });
    const r = await s.tool.execute({ charter_yaml: YAML }, ctx());
    expect(r).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(!r.ok && r.error).toContain('invalid_id');
  });

  it('refuses an empty or oversized charter before calling the port', async () => {
    const s = setup({ ok: true, created: true, mission: { id: 'a', state: 'draft' } });
    for (const v of ['', 7, 'x'.repeat(40_000)]) {
      expect(await s.tool.execute({ charter_yaml: v }, ctx())).toMatchObject({ ok: false });
    }
    expect(s.saved).toHaveLength(0);
  });

  it('is not available when no actor resolves', async () => {
    const tool = createMissionDefineTool({
      charters: { save: async () => ({ ok: false, code: 'x', message: 'x' }) },
      resolveActor: () => null,
    }) as Tool;
    expect(await tool.execute({ charter_yaml: YAML }, ctx())).toMatchObject({
      ok: false,
      code: 'not_available',
    });
  });

  it('its own user-facing text carries no internal word', async () => {
    const s = setup({ ok: true, created: true, mission: { id: 'a', state: 'draft' } });
    const ok = await s.tool.execute({ charter_yaml: YAML }, ctx());
    const refused = await setup({ ok: false, code: 'owner_required', message: 'x' }).tool.execute(
      { charter_yaml: YAML },
      ctx(),
    );
    const text = JSON.stringify([ok, refused]);
    for (const w of BANNED) expect(text.includes(w), w).toBe(false);
  });
});
