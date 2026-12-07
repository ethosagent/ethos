// Task 2.7: the `git` class of the grant gate. A push is allowed only to the one local bare repo the
// charter names; any other remote (a URL, a different path) is out of grant, logged `tool_blocked`
// and never asked, in standard and yolo alike. Enforcers: `grantCovers` and `normalizeGitRemotePath`.
import type {
  BeforeToolCallPayload,
  MissionCharter,
  MissionGrant,
  MissionToolMetaTable,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { normalizeGitRemotePath } from '../act/git-remote';
import { createMissionGrantGate, grantCovers } from '../act/grant-gate';
import { GIT_PUSH_META, STATIC_TOOL_META } from '../act/tool-meta';
import { charterDoc } from './fixtures';

const REMOTE = '/srv/repos/auth-flow.git';
const GRANT: MissionGrant = { git: { remote: REMOTE } };

describe('normalizeGitRemotePath', () => {
  it('accepts an absolute path and strips trailing and doubled slashes', () => {
    expect(normalizeGitRemotePath(REMOTE)).toBe(REMOTE);
    expect(normalizeGitRemotePath(`${REMOTE}/`)).toBe(REMOTE);
    expect(normalizeGitRemotePath('/srv//repos///auth-flow.git//')).toBe(REMOTE);
  });
  it('refuses URLs, relative paths, tilde, dot segments, controls and non-strings', () => {
    for (const bad of [
      'https://github.com/acme/site.git',
      'git@github.com:acme/site.git',
      'file:///srv/repos/a.git',
      'ssh://host/srv/a.git',
      '/srv/https://github.com/x',
      'repos/a.git',
      './a.git',
      '~/ethos-test/a.git',
      '/srv/repos/../other.git',
      '/srv/./a.git',
      '/srv/a.git\n',
      '/srv/a\u0000.git',
      '/srv\\a.git',
      '/',
      '',
      '   ',
    ]) {
      expect(normalizeGitRemotePath(bad), bad).toBeNull();
    }
    expect(normalizeGitRemotePath(undefined)).toBeNull();
    expect(normalizeGitRemotePath(7)).toBeNull();
  });
});

describe('grantCovers: git class', () => {
  const push = (target: string, g: MissionGrant = GRANT) =>
    grantCovers(g, 1, { class: 'git_push', target });
  it('covers exactly the granted remote', () => {
    expect(push(`git:${REMOTE}`)).toEqual({ ok: true });
    expect(push('git:/srv/repos/other.git')).toEqual({ ok: false, code: 'out_of_grant' });
    expect(push('git:https://github.com/acme/site.git')).toEqual({
      ok: false,
      code: 'out_of_grant',
    });
    expect(push(`git:${REMOTE}/../other.git`).ok).toBe(false);
  });
  it('normalises the granted remote, so a trailing slash in the charter still matches', () => {
    expect(push(`git:${REMOTE}`, { git: { remote: `${REMOTE}/` } }).ok).toBe(true);
  });
  it('a granted remote that is not an absolute path (URL, tilde) covers nothing', () => {
    for (const remote of ['https://github.com/acme/site.git', '~/ethos-test/a.git']) {
      expect(push(`git:${remote}`, { git: { remote } }).ok).toBe(false);
    }
  });
  it('a grant with no git section covers no git target', () => {
    expect(push(`git:${REMOTE}`, {}).ok).toBe(false);
  });
  it('git_push is above level 0 and git_merge above level 1', () => {
    expect(grantCovers(GRANT, 0, { class: 'git_push', target: `git:${REMOTE}` })).toEqual({
      ok: false,
      code: 'above_level',
    });
    expect(grantCovers(GRANT, 1, { class: 'git_merge', target: `git:${REMOTE}` }).ok).toBe(false);
  });
});

function gateOf(mode: 'standard' | 'yolo', meta: MissionToolMetaTable) {
  const appended: Array<{ kind: string; payload: unknown }> = [];
  const charter = charterDoc({ level: 1, mode, grant: GRANT }) as unknown as MissionCharter;
  const gate = createMissionGrantGate({
    sessionMission: () => 'auth-flow',
    guard: {
      check: async () => ({
        ok: true,
        charter,
        mission: { id: 'auth-flow', level: 1, mode } as never,
      }),
    },
    meta,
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

const META: MissionToolMetaTable = { ...STATIC_TOOL_META, git_push: GIT_PUSH_META };

describe.each(['standard', 'yolo'] as const)('git push through the gate (%s)', (mode) => {
  it('lets a push to the granted bare repo through with no event', async () => {
    const { call, appended } = gateOf(mode, META);
    expect(await call('git_push', { remote: REMOTE, branch: 'feat/a' })).toEqual({});
    expect(await call('git_push', { remote: `${REMOTE}/`, branch: 'feat/a' })).toEqual({});
    expect(appended).toEqual([]);
  });

  it('refuses a push to https://github.com/... as out_of_grant, logged tool_blocked, never asked', async () => {
    const { call, appended } = gateOf(mode, META);
    const r = await call('git_push', {
      remote: 'https://github.com/acme/site.git',
      branch: 'feat/a',
    });
    expect(r).toEqual({ error: 'out of mission grant: out_of_grant' });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      kind: 'tool_blocked',
      payload: {
        tool: 'git_push',
        class: 'git_push',
        target: 'git:https://github.com/acme/site.git',
        code: 'out_of_grant',
        gate: 'grant',
      },
    });
  });

  it('refuses a different local path and an unreadable remote, each logged once', async () => {
    const { call, appended } = gateOf(mode, META);
    expect(await call('git_push', { remote: '/srv/repos/other.git', branch: 'b' })).toEqual({
      error: 'out of mission grant: out_of_grant',
    });
    expect(await call('git_push', { remote: `${REMOTE}/../other.git`, branch: 'b' })).toEqual({
      error: 'out of mission grant: out_of_grant',
    });
    expect(await call('git_push', { remote: 42, branch: 'b' })).toEqual({
      error: 'out of mission grant: remote_unreadable',
    });
    expect(appended.map((e) => e.kind)).toEqual(['tool_blocked', 'tool_blocked', 'tool_blocked']);
  });

  it('refuses a terminal `git push github.com` by the static table, logged tool_blocked', async () => {
    const { call, appended } = gateOf(mode, META);
    for (const command of [
      'git push github.com main',
      'git push https://github.com/acme/site.git main',
      `cd x && git push ${REMOTE} main`,
    ]) {
      expect(await call('terminal', { command }), command).toEqual({
        error: 'out of mission grant: use_mission_tool',
      });
    }
    expect(appended).toHaveLength(3);
    for (const e of appended) {
      expect(e).toMatchObject({
        kind: 'tool_blocked',
        payload: { tool: 'terminal', code: 'use_mission_tool', gate: 'grant' },
      });
    }
    // The only event kind written is the refusal: nothing was asked of the owner.
    expect(appended.every((e) => e.kind === 'tool_blocked')).toBe(true);
  });
});
