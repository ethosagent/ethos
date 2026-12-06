// Task 2.1: the grant gate. `grantCovers` is pure; `createMissionGrantGate` composes the guard,
// the tool-meta table and the audit (enforcers: act/grant-gate.ts, act/tool-meta.ts).
import type {
  BeforeToolCallPayload,
  MissionCharter,
  MissionGrant,
  MissionLevel,
  MissionToolMetaTable,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  createMissionGrantGate,
  decideMissionCall,
  grantCovers,
  type MissionGrantGateDeps,
} from '../act/grant-gate';
import { STATIC_TOOL_META, terminalEffect } from '../act/tool-meta';
import { charterDoc } from './fixtures';

const GRANT: MissionGrant = { github: { org: 'Acme', repos: ['habit-*', 'site'] } };

describe('grantCovers: GitHub targets', () => {
  const pr = (target: string) => grantCovers(GRANT, 1, { class: 'pr_open', target });
  it('allows an in-grant repo, case-insensitively', () => {
    expect(pr('github:acme/site')).toEqual({ ok: true });
    expect(pr('github:ACME/SITE')).toEqual({ ok: true });
    expect(pr('github:Acme/habit-web')).toEqual({ ok: true });
  });
  it('refuses another org and an unnamed repo', () => {
    expect(pr('github:other/site')).toEqual({ ok: false, code: 'out_of_grant' });
    expect(pr('github:acme/secret')).toEqual({ ok: false, code: 'out_of_grant' });
  });
  it('`habit-*` matches habit-a, not habitx and not habit-a/b', () => {
    expect(pr('github:acme/habit-a')).toEqual({ ok: true });
    expect(pr('github:acme/habitx')).toEqual({ ok: false, code: 'out_of_grant' });
    expect(pr('github:acme/habit-a/b')).toEqual({ ok: false, code: 'out_of_grant' });
  });
  it('a regex metacharacter in a pattern is literal', () => {
    const g: MissionGrant = { github: { org: 'acme', repos: ['a.b'] } };
    expect(grantCovers(g, 1, { class: 'pr_open', target: 'github:acme/axb' }).ok).toBe(false);
    expect(grantCovers(g, 1, { class: 'pr_open', target: 'github:acme/a.b' }).ok).toBe(true);
  });
  it('a grant with no github section covers no github target', () => {
    expect(grantCovers({}, 1, { class: 'pr_open', target: 'github:acme/site' }).ok).toBe(false);
  });
  it('git paths are compared exactly', () => {
    const g: MissionGrant = { git: { remote: '/srv/repos/a.git' } };
    expect(grantCovers(g, 1, { class: 'git_push', target: 'git:/srv/repos/a.git' }).ok).toBe(true);
    expect(grantCovers(g, 1, { class: 'git_push', target: 'git:/srv/repos/a.git/' }).ok).toBe(
      false,
    );
    expect(grantCovers(g, 1, { class: 'git_push', target: 'git:/srv/repos/b.git' }).ok).toBe(false);
  });
  it('workspace work needs no target in the grant', () => {
    expect(grantCovers({}, 1, { class: 'workspace', target: 'workspace:g1' })).toEqual({
      ok: true,
    });
  });
  it('deploy targets are matched against vercel projects and the local port', () => {
    const g: MissionGrant = {
      deploy: [{ vercel: { projects: ['habit-*'] } }, { local: { compose: 'c.yml', port: 3000 } }],
    };
    expect(grantCovers(g, 3, { class: 'deploy', target: 'deploy:vercel:habit-web' }).ok).toBe(true);
    expect(grantCovers(g, 3, { class: 'deploy', target: 'deploy:vercel:other' }).ok).toBe(false);
    expect(grantCovers(g, 3, { class: 'deploy', target: 'deploy:local:3000' }).ok).toBe(true);
    expect(grantCovers(g, 3, { class: 'deploy', target: 'deploy:local:3001' }).ok).toBe(false);
  });
});

// A guard that says the mission is actionable at `level` with `grant`.
function gateOf(
  level: MissionLevel,
  grant: MissionGrant,
  over: Partial<MissionGrantGateDeps> = {},
) {
  const appended: Array<Parameters<MissionGrantGateDeps['audit']['append']>[0]> = [];
  const charter = charterDoc({ level, grant }) as unknown as MissionCharter;
  const deps: MissionGrantGateDeps = {
    sessionMission: (id) => (id.startsWith('goal:g1') ? 'habit-coach' : null),
    guard: {
      check: async () => ({
        ok: true,
        charter,
        mission: { id: 'habit-coach', level } as never,
      }),
    },
    meta: {
      ...STATIC_TOOL_META,
      pr_open: {
        effect: 'class',
        classOf: (a) => ({ class: 'pr_open', target: `github:${String(a.repo)}` }),
      },
    },
    audit: {
      append: (i) => {
        appended.push(i);
        return {} as never;
      },
    },
    ...over,
  };
  const gate = createMissionGrantGate(deps);
  const call = (toolName: string, args: unknown, sessionId = 'goal:g1:1') =>
    gate({ sessionId, toolCallId: 'c1', toolName, args } as BeforeToolCallPayload);
  return { call, appended, deps };
}

describe('createMissionGrantGate', () => {
  it('lets an in-grant call through with no audit event', async () => {
    const { call, appended } = gateOf(1, GRANT);
    expect(await call('pr_open', { repo: 'acme/site' })).toEqual({});
    expect(appended).toEqual([]);
  });

  it('refuses an out-of-org call with the code and one tool_blocked event', async () => {
    const { call, appended } = gateOf(1, GRANT);
    expect(await call('pr_open', { repo: 'evil/site' })).toEqual({
      error: 'out of mission grant: out_of_grant',
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      missionId: 'habit-coach',
      kind: 'tool_blocked',
      actor: 'mission:habit-coach',
      payload: {
        tool: 'pr_open',
        class: 'pr_open',
        target: 'github:evil/site',
        code: 'out_of_grant',
        gate: 'grant',
      },
    });
  });

  it('refuses a tool nobody classified: tool_unclassified', async () => {
    const { call } = gateOf(1, GRANT);
    expect(await call('brand_new_tool', {})).toEqual({
      error: 'out of mission grant: tool_unclassified',
    });
    // a name on the prototype is not a table entry
    expect(await call('constructor', {})).toEqual({
      error: 'out of mission grant: tool_unclassified',
    });
  });

  it('does not touch a session that is not a mission session', async () => {
    const { call, appended } = gateOf(1, GRANT);
    expect(await call('brand_new_tool', {}, 'cli:chat')).toEqual({});
    expect(appended).toEqual([]);
  });

  it('refuses when the guard refuses, naming the guard code', async () => {
    const { call, appended } = gateOf(1, GRANT, {
      guard: { check: async () => ({ ok: false, code: 'mission_paused' }) },
    });
    expect(await call('read_file', {})).toEqual({
      error: 'out of mission grant: mission_not_actionable:mission_paused',
    });
    expect(appended).toHaveLength(1);
  });

  it('fails closed when the guard throws', async () => {
    const { call, appended } = gateOf(1, GRANT, {
      guard: {
        check: async () => {
          throw new Error('boom');
        },
      },
    });
    const r = await call('read_file', {});
    expect(r.error).toMatch(/^out of mission grant: gate_error/);
    expect(appended).toEqual([]);
  });

  it('still refuses (and says the record is missing) when the audit throws', async () => {
    const { call } = gateOf(1, GRANT, {
      audit: {
        append: () => {
          throw new Error('db down');
        },
      },
    });
    expect(await call('brand_new_tool', {})).toEqual({
      error: 'out of mission grant: tool_unclassified (audit_failed)',
    });
  });

  it('refuses a refuse-effect tool with its own code and a non-object args value', async () => {
    const { call } = gateOf(1, GRANT);
    expect(await call('send_message', {})).toEqual({
      error: 'out of mission grant: outbound_message',
    });
    expect(await call('terminal', 'rm -rf /')).toEqual({
      error: 'out of mission grant: command_unreadable',
    });
  });
});

describe('terminal tripwire', () => {
  const refused = [
    'git push origin main',
    'git -C repo push',
    'git remote set-url origin https://x',
    'cd a && gh pr create',
    'curl -X POST https://x',
    'curl https://x --data a=b',
    'wget --post-data=a https://x -d a',
    'npm publish',
    'pnpm publish --access public',
    'docker push img',
    'ssh host ls',
    'scp a host:/b',
    'rsync -a . host:/dst',
  ];
  it.each(refused)('refuses %s', (cmd) => {
    expect(terminalEffect(cmd)).toEqual({ refuse: 'use_mission_tool' });
  });
  const local = [
    'git status',
    'git commit -m "push the button"',
    'pnpm test',
    'curl https://x',
    'ls -la',
  ];
  it.each(local)('allows %s', (cmd) => {
    expect(terminalEffect(cmd)).toEqual({ local: true });
  });

  it('terminal runs inside a level-1 mission and is refused for a push', async () => {
    const meta: MissionToolMetaTable = STATIC_TOOL_META;
    const base = {
      sessionMission: () => 'm',
      guard: {
        check: async () => ({
          ok: true as const,
          charter: charterDoc({ level: 1 }) as unknown as MissionCharter,
          mission: { id: 'm', level: 1 } as never,
        }),
      },
      meta,
    };
    const ok = await decideMissionCall(base, {
      sessionId: 's',
      toolName: 'terminal',
      args: { command: 'pnpm test' },
    });
    expect(ok.verdict).toBe('allow');
    const bad = await decideMissionCall(base, {
      sessionId: 's',
      toolName: 'terminal',
      args: { command: 'git push' },
    });
    expect(bad).toMatchObject({ verdict: 'refuse', code: 'use_mission_tool' });
  });
});
