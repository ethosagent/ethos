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
    // Task 3.2b: a local target is `deploy:local:<port>:<compose>`; the port alone covers nothing.
    expect(grantCovers(g, 3, { class: 'deploy', target: 'deploy:local:3000:c.yml' }).ok).toBe(true);
    expect(grantCovers(g, 3, { class: 'deploy', target: 'deploy:local:3001:c.yml' }).ok).toBe(
      false,
    );
    expect(grantCovers(g, 3, { class: 'deploy', target: 'deploy:local:3000' }).ok).toBe(false);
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
    contained: () => true,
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
    // A fixed message: the thrown text never reaches the model. The refusal is audited.
    expect(r).toEqual({ error: 'out of mission grant: gate_error' });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      missionId: 'habit-coach',
      kind: 'tool_blocked',
      payload: { tool: 'read_file', code: 'gate_error', gate: 'grant' },
    });
  });

  it('fails closed with a fixed message when the session resolver throws', async () => {
    const { call, appended } = gateOf(1, GRANT, {
      sessionMission: () => {
        throw new Error('db path /secret');
      },
    });
    expect(await call('read_file', {})).toEqual({
      error: 'out of mission grant: gate_error (mission gate unavailable)',
    });
    // No mission is known, so there is nothing to attach an event to.
    expect(appended).toEqual([]);
  });

  it('caps the tool and target strings in the audit payload', async () => {
    const { call, appended } = gateOf(1, GRANT);
    await call('x'.repeat(500), {});
    await call('pr_open', { repo: `evil/${'y'.repeat(500)}` });
    for (const e of appended) {
      const p = e.payload as { tool: string; target: string | null };
      expect(p.tool.length).toBeLessThanOrEqual(200);
      expect((p.target ?? '').length).toBeLessThanOrEqual(200);
    }
    expect(appended).toHaveLength(2);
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

describe('grantCovers: caps and targets (S3, S6)', () => {
  const G: MissionGrant = {
    github: { org: 'acme', repos: ['*'] },
    spend: { usd_per_day: 10 },
    deploy: [{ vercel: { projects: ['*'] } }],
    services: ['*'],
    hardline_allowed: [{ class: 'payment', max_usd: 50 }],
  } as MissionGrant;
  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY, '5' as unknown as number])(
    'spend usd %s is over_cap',
    (usd) => {
      expect(grantCovers(G, 4, { class: 'spend', target: 'workspace:g', usd })).toEqual({
        ok: false,
        code: 'over_cap',
      });
    },
  );
  it('a finite usd within the cap passes; one over it does not', () => {
    expect(grantCovers(G, 4, { class: 'spend', target: 'workspace:g', usd: 5 }).ok).toBe(true);
    expect(grantCovers(G, 4, { class: 'spend', target: 'workspace:g', usd: 11 }).ok).toBe(false);
  });
  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])('payment usd %s is over_cap', (usd) => {
    expect(grantCovers(G, 4, { class: 'payment', target: 'x', usd })).toEqual({
      ok: false,
      code: 'over_cap',
    });
  });
  it.each([
    'github:acme/..',
    'github:acme/.',
    'github:..',
    'github:acme/habit-a%2F..%2Fother',
    'github:acme/a?b',
    'github:acme/a#b',
    'github:ac me/a',
    'github:a%2Fb/site',
  ])('refuses github target %s', (target) => {
    expect(grantCovers(G, 1, { class: 'pr_open', target })).toEqual({
      ok: false,
      code: 'out_of_grant',
    });
  });
  it('still allows a plain repo with dots, dashes and underscores', () => {
    expect(grantCovers(G, 1, { class: 'pr_open', target: 'github:acme/my_repo-1.x' }).ok).toBe(
      true,
    );
  });
  it.each(['deploy:vercel:..', 'deploy:vercel:a?b', 'deploy:vercel:a#b', 'deploy:vercel:a%2Fb'])(
    'refuses %s',
    (target) => {
      expect(grantCovers(G, 3, { class: 'deploy', target })).toEqual({
        ok: false,
        code: 'out_of_grant',
      });
    },
  );
  it.each(['service:..', 'service:a?b', 'service:a#b', 'service:a%2Fb'])('refuses %s', (target) => {
    expect(grantCovers(G, 4, { class: 'service_create', target })).toEqual({
      ok: false,
      code: 'out_of_grant',
    });
  });
});

describe('STATIC_TOOL_META: tools that are not sandbox-local (S2)', () => {
  const expected: Record<string, string> = {
    memory_write: 'self_modification',
    clarify: 'owner_ask',
    decide: 'owner_ask',
    think_deeper: 'spend_tool',
    vision_analyze: 'spend_tool',
    video_analyze: 'spend_tool',
    web_extract: 'network_tool',
    browse_url: 'network_tool',
    browser_navigate: 'network_tool',
    web_search: 'network_tool',
    engine_ask: 'network_tool',
    x_search: 'network_tool',
    reddit_search: 'network_tool',
    reddit_thread: 'network_tool',
    reddit_web_search: 'network_tool',
  };
  it.each(Object.entries(expected))('%s is refused %s', (name, code) => {
    expect(STATIC_TOOL_META[name]).toEqual({ effect: 'refuse', code });
  });
});

describe('terminal tripwire', () => {
  const shellTools = ['run_tests', 'lint'];
  it.each(shellTools)('%s with a push command is refused use_mission_tool', async (toolName) => {
    const base = {
      sessionMission: () => 'm',
      guard: {
        check: async () => ({
          ok: true as const,
          charter: charterDoc({ level: 1 }) as unknown as MissionCharter,
          mission: { id: 'm', level: 1 } as never,
        }),
      },
      meta: STATIC_TOOL_META,
    };
    const call = (args: unknown) => decideMissionCall(base, { sessionId: 's', toolName, args });
    expect(await call({ command: 'git push origin main' })).toMatchObject({
      verdict: 'refuse',
      code: 'use_mission_tool',
    });
    expect(await call({ command: 5 })).toMatchObject({
      verdict: 'refuse',
      code: 'command_unreadable',
    });
    // No command means the tool's own default (`pnpm test`): local.
    expect((await call({})).verdict).toBe('allow');
    expect((await call({ command: 'pnpm test' })).verdict).toBe('allow');
  });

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
    'curl -d x http://h',
    'curl -sd x http://h',
    'curl -F a=b http://h',
    'curl -sF a=b http://h',
    'curl -T f http://h',
    'curl -X POST http://h',
    'curl -X post http://h',
    'curl -fsSL -X POST http://h',
    'curl --data-binary @f http://h',
    'curl --data-raw x http://h',
    'curl --data-urlencode a=b http://h',
    "curl --json '{}' http://h",
    'curl --request=PUT http://h',
    'x=$(curl -d a http://h)',
    'curl -s \\\n  -d x http://h',
    'wget --post-data=a http://h',
    'wget --post-file=f http://h',
    'wget --method=POST http://h',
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
    'curl -fsS http://localhost:3000/health',
    'curl -D - http://localhost:3000',
    'curl -f http://localhost:3000',
    'wget -T 5 http://localhost:3000',
    'curl -s http://localhost:3000/health\n[ -d dist ] && echo ok',
    'curl -s http://localhost:3000/health\nread -t 5 x\ntest -t 0',
    'curl -s http://h\nrsync -a . dst\nls -d x',
  ];
  it.each(local)('allows %s', (cmd) => {
    expect(terminalEffect(cmd)).toEqual({ local: true });
  });

  it('allows a multi-line local health-check script', () => {
    const script = [
      'set -euo pipefail',
      'npm ci',
      'npm run build',
      'log_file=$(mktemp)',
      'npm start >"$log_file" 2>&1 &',
      'server_pid=$!',
      "status=$(curl --silent --output /tmp/health-body.json --write-out '%{http_code}' http://localhost:3000/health || true)",
      '[ -d dist ] || exit 1',
      'read -t 5 -r line < "$log_file" || true',
      "unknown_status=$(curl --silent --output /tmp/not-found-body.json --write-out '%{http_code}' http://localhost:3000/not-found)",
      'test -t 0 || true',
      'kill "$server_pid"',
    ].join('\n');
    expect(terminalEffect(script)).toEqual({ local: true });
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

// ADR 0015 (G-MSN-EXEC): the four exec tools are readmitted to a mission goal turn only when the
// caller proved they run in the box. This is the per-call backstop: host fallback in the tools runs
// `bash -c` on the host when no backend routes. Enforcer: createMissionGrantGate `contained`.
describe('exec tools are refused exec_not_contained unless the call runs in the box', () => {
  const EXEC = ['terminal', 'run_code', 'run_tests', 'lint'];
  const args = { command: 'echo hi', code: 'print(1)' };
  it.each(EXEC)('%s with contained false is refused and audited', async (name) => {
    const { call, appended } = gateOf(1, GRANT, { contained: () => false });
    expect(await call(name, args)).toEqual({ error: 'out of mission grant: exec_not_contained' });
    expect(appended[0]).toMatchObject({
      kind: 'tool_blocked',
      payload: { code: 'exec_not_contained', tool: name },
    });
  });
  it.each(EXEC)('%s with contained true is allowed', async (name) => {
    const { call, appended } = gateOf(1, GRANT, { contained: () => true });
    expect(await call(name, args)).toEqual({});
    expect(appended).toEqual([]);
  });
  it('asks contained with the session and the turn personality, awaiting an async answer', async () => {
    const seen: unknown[] = [];
    const { deps } = gateOf(1, GRANT, {
      contained: async (c) => {
        seen.push(c);
        return false;
      },
    });
    const gate = createMissionGrantGate(deps);
    const out = await gate({
      sessionId: 'goal:g1:1',
      toolCallId: 'c',
      toolName: 'terminal',
      args: { command: 'ls' },
      personalityId: 'engineer',
    } as BeforeToolCallPayload);
    expect(out).toEqual({ error: 'out of mission grant: exec_not_contained' });
    expect(seen).toEqual([{ sessionId: 'goal:g1:1', personalityId: 'engineer' }]);
  });
  it('a throwing contained refuses gate_error; other tools never ask it', async () => {
    let asked = 0;
    const boom = gateOf(1, GRANT, {
      contained: () => {
        asked++;
        throw new Error('x');
      },
    });
    expect(await boom.call('terminal', { command: 'ls' })).toEqual({
      error: 'out of mission grant: gate_error',
    });
    expect(await boom.call('pr_open', { repo: 'acme/site' })).toEqual({});
    expect(asked).toBe(1);
  });
});

// The process tools read or act on the dataDir-wide HOST process registry (tools-process
// listProcesses/readProcessLogs), not the mission's box. Enforcer: STATIC_TOOL_META `host_process`.
describe('host process tools are refused host_process', () => {
  const PROCESS_TOOLS = [
    'process_list',
    'process_logs',
    'process_stop',
    'process_wait',
    'process_watch',
    'process_start',
  ];
  it.each(PROCESS_TOOLS)('%s is a host_process refusal in the table', (name) => {
    expect(STATIC_TOOL_META[name]).toEqual({ effect: 'refuse', code: 'host_process' });
  });
  it.each(PROCESS_TOOLS)('the gate refuses %s with host_process and audits it', async (name) => {
    const { call, appended } = gateOf(1, GRANT);
    expect(await call(name, { command: 'ls', id: 'p1' })).toEqual({
      error: 'out of mission grant: host_process',
    });
    expect(appended[0]).toMatchObject({ kind: 'tool_blocked', payload: { code: 'host_process' } });
  });
});

// G1: the four file tools run on the HOST through `ctx.scopedFs` (ScopedFsImpl), never in the box,
// so a mission goal may not call them. Enforcer: STATIC_TOOL_META `host_fs` (act/tool-meta.ts).
describe('host file tools are refused host_fs', () => {
  const FILE_TOOLS = ['read_file', 'write_file', 'patch_file', 'search_files'];
  it.each(FILE_TOOLS)('%s is a host_fs refusal in the table', (name) => {
    expect(STATIC_TOOL_META[name]).toEqual({ effect: 'refuse', code: 'host_fs' });
  });
  it.each(FILE_TOOLS)('the gate refuses %s with host_fs and audits it', async (name) => {
    const { call, appended } = gateOf(1, GRANT);
    expect(await call(name, { path: '/tmp/x' })).toEqual({
      error: 'out of mission grant: host_fs',
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({ kind: 'tool_blocked', payload: { code: 'host_fs' } });
  });
});
