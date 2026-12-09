// Task 2.1: the level bounds the KINDS of effect (enforcer: LEVEL_ACTION_CLASSES / grantCovers).
import type { MissionGrant, MissionLevel } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { decideMissionCall, grantCovers, LEVEL_ACTION_CLASSES } from '../act/grant-gate';

const GRANT: MissionGrant = { github: { org: 'acme', repos: ['site'] } };

describe('LEVEL_ACTION_CLASSES', () => {
  it('level 0 executes nothing', () => {
    expect(LEVEL_ACTION_CLASSES[0]).toEqual([]);
  });
  it('each level adds to the one below', () => {
    for (const l of [1, 2, 3, 4] as MissionLevel[]) {
      for (const c of LEVEL_ACTION_CLASSES[(l - 1) as MissionLevel]) {
        expect(LEVEL_ACTION_CLASSES[l]).toContain(c);
      }
    }
  });
  it('pins the table', () => {
    expect(LEVEL_ACTION_CLASSES[1]).toEqual(['workspace', 'pr_open', 'git_push', 'undo']);
    expect(LEVEL_ACTION_CLASSES[2]).toContain('pr_merge');
    expect(LEVEL_ACTION_CLASSES[2]).toContain('git_merge');
    expect(LEVEL_ACTION_CLASSES[3]).toEqual(expect.arrayContaining(['deploy', 'rollback']));
    expect(LEVEL_ACTION_CLASSES[4]).toEqual(
      expect.arrayContaining(['repo_create', 'service_create', 'spend', 'payment', 'dns_change']),
    );
  });
});

describe('level versus class', () => {
  it('pr_merge granted at level 1 is refused above_level, allowed at level 2', () => {
    const a = { class: 'pr_merge', target: 'github:acme/site' } as const;
    expect(grantCovers(GRANT, 1, a)).toEqual({ ok: false, code: 'above_level' });
    expect(grantCovers(GRANT, 2, a)).toEqual({ ok: true });
  });
  it('pr_open and deploy at level 0 are above_level', () => {
    expect(grantCovers(GRANT, 0, { class: 'pr_open', target: 'github:acme/site' }).ok).toBe(false);
    expect(grantCovers(GRANT, 2, { class: 'deploy', target: 'deploy:local:3000' })).toEqual({
      ok: false,
      code: 'above_level',
    });
  });
  it('level 0 refuses even a tool whose effect is none', async () => {
    const deps = (level: MissionLevel) => ({
      sessionMission: () => 'm',
      guard: {
        check: async () => ({
          ok: true as const,
          charter: { grant: {}, level } as never,
          mission: { id: 'm', level } as never,
        }),
      },
      meta: { read_file: { effect: 'none' as const } },
    });
    const call = { sessionId: 's', toolName: 'read_file', args: {} };
    expect(await decideMissionCall(deps(0), call)).toMatchObject({
      verdict: 'refuse',
      code: 'above_level',
    });
    expect(await decideMissionCall(deps(1), call)).toMatchObject({ verdict: 'allow' });
  });
});
