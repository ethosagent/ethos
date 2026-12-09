// Task 3.1: `pr_merge` and `git_merge` through the grant gate. Enforcers: `LEVEL_ACTION_CLASSES`
// (`above_level` at level 1), `gitCovers` / `githubCovers` (`out_of_grant`) through `grantCovers`,
// and `terminalEffect` (a shell `git push` / `gh pr merge` is refused `use_mission_tool`). Level 2
// is reached through the gate's own charter, not `MAX_AVAILABLE_LEVEL` (3).
import type {
  BeforeToolCallPayload,
  MissionCharter,
  MissionGrant,
  MissionLevel,
  MissionToolEffect,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionGrantGate } from '../act/grant-gate';
import { GIT_MERGE_META, STATIC_TOOL_META } from '../act/tool-meta';
import { charterDoc } from './fixtures';

const REMOTE = '/srv/repos/auth-flow.git';
const GRANT: MissionGrant = { git: { remote: REMOTE }, github: { org: 'acme', repos: ['app'] } };
// mission-runner may not import tools-missions, so `pr_merge`'s declaration is a stand-in with the
// same output; the real `PR_MERGE_META` is pinned by tools-missions pr-merge.test.ts.
const PR_MERGE_STAND_IN: MissionToolEffect = {
  effect: 'class',
  classOf: (args) => {
    const repo = String(args.repo);
    return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo) && !repo.split('/').includes('..')
      ? { class: 'pr_merge', target: `github:${repo}` }
      : { refuse: 'repo_unreadable' };
  },
};
const META = { ...STATIC_TOOL_META, git_merge: GIT_MERGE_META, pr_merge: PR_MERGE_STAND_IN };

function gateOf(level: MissionLevel, mode: 'standard' | 'yolo') {
  const appended: Array<{ kind: string; payload: unknown }> = [];
  const charter = charterDoc({ level, mode, grant: GRANT }) as unknown as MissionCharter;
  const gate = createMissionGrantGate({
    sessionMission: () => 'auth-flow',
    guard: {
      check: async () => ({
        ok: true,
        charter,
        mission: { id: 'auth-flow', level, mode } as never,
      }),
    },
    meta: META,
    contained: () => true,
    audit: {
      append: (i) => {
        appended.push({ kind: i.kind, payload: i.payload });
        return {} as never;
      },
    },
  });
  const call = (toolName: string, args: unknown) =>
    gate({ sessionId: 's1', toolCallId: 'c1', toolName, args } as BeforeToolCallPayload);
  return { call, appended };
}

describe.each(['standard', 'yolo'] as const)('merge tools through the gate (%s)', (mode) => {
  it('refuses git_merge and pr_merge at level 1 as above_level, logged tool_blocked', async () => {
    const { call, appended } = gateOf(1, mode);
    expect(await call('git_merge', { remote: REMOTE, branch: 'feat/a' })).toEqual({
      error: 'out of mission grant: above_level',
    });
    expect(await call('pr_merge', { repo: 'acme/app', number: 7 })).toEqual({
      error: 'out of mission grant: above_level',
    });
    expect(appended.map((e) => e.kind)).toEqual(['tool_blocked', 'tool_blocked']);
    expect(appended[0]?.payload).toMatchObject({ tool: 'git_merge', class: 'git_merge' });
    expect(appended[1]?.payload).toMatchObject({ tool: 'pr_merge', class: 'pr_merge' });
  });

  it('lets the granted remote and repo through at level 2, with no event', async () => {
    const { call, appended } = gateOf(2, mode);
    expect(await call('git_merge', { remote: `${REMOTE}/`, branch: 'feat/a' })).toEqual({});
    expect(await call('pr_merge', { repo: 'acme/app', number: 7 })).toEqual({});
    expect(appended).toEqual([]);
  });

  it('refuses git_merge to any other remote as out_of_grant, logged tool_blocked, never asked', async () => {
    const { call, appended } = gateOf(2, mode);
    for (const remote of [
      'https://github.com/acme/site.git',
      '/srv/repos/other.git',
      `${REMOTE}/../other.git`,
    ]) {
      expect(await call('git_merge', { remote, branch: 'b' }), remote).toEqual({
        error: 'out of mission grant: out_of_grant',
      });
    }
    expect(await call('git_merge', { remote: 42, branch: 'b' })).toEqual({
      error: 'out of mission grant: remote_unreadable',
    });
    expect(appended).toHaveLength(4);
    for (const e of appended) {
      expect(e).toMatchObject({ kind: 'tool_blocked', payload: { gate: 'grant' } });
    }
  });

  it('refuses pr_merge on a repo that is not granted or not readable', async () => {
    const { call } = gateOf(2, mode);
    expect(await call('pr_merge', { repo: 'acme/other', number: 7 })).toEqual({
      error: 'out of mission grant: out_of_grant',
    });
    expect(await call('pr_merge', { repo: '../x', number: 7 })).toEqual({
      error: 'out of mission grant: repo_unreadable',
    });
  });

  it('still refuses a terminal git push or gh pr merge at level 2: use the mission tool', async () => {
    const { call, appended } = gateOf(2, mode);
    for (const command of [
      'git push origin main',
      'git push https://github.com/acme/site.git main',
      `git push ${REMOTE} feat/a:main`,
      'gh pr merge 7 --squash',
    ]) {
      expect(await call('terminal', { command }), command).toEqual({
        error: 'out of mission grant: use_mission_tool',
      });
    }
    expect(appended).toHaveLength(4);
  });
});
