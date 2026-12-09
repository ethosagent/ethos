// Task 2.5c: the pure pieces of the mission Act wiring (mission-act-wiring.ts) and the late-bound
// binding (mission-act-binding.ts). The composed path is pinned by mission-act-e2e.test.ts.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultHookRegistry } from '@ethosagent/core';
import type { GoalRunnerConfig } from '@ethosagent/goal-runner';
import { UnresolvedSessionError } from '@ethosagent/mission-runner';
import type {
  AgentEvent,
  ExecutionPosture,
  PersonalityConfig,
  SandboxWorkloadKind,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionActBinding } from '../mission-act-binding';
import {
  ACP_TOOL_META,
  createMissionPosturePorts,
  createMissionSessionResolver,
  createSandboxExecPort,
  goalOfSessionKey,
  MISSION_TOOL_META,
  type MissionBoxes,
  missionTagOf,
  ownPrOf,
} from '../mission-act-wiring';

describe('missionTagOf / goalOfSessionKey', () => {
  it('reads mission and goal session keys, nothing else', () => {
    expect(missionTagOf('mission:m1:report')).toEqual({ kind: 'mission', missionId: 'm1' });
    expect(missionTagOf('goal:g1:2')).toEqual({ kind: 'goal', goalId: 'g1' });
    expect(missionTagOf('web:chat')).toBeNull();
    expect(missionTagOf('goalpost:x')).toBeNull();
    expect(goalOfSessionKey('goal:g1:2')).toBe('g1');
    expect(goalOfSessionKey('mission:m1')).toBeNull();
  });
});

describe('MISSION_TOOL_META', () => {
  it('classifies the mission tools; define and report are refused for a mission goal', () => {
    expect(MISSION_TOOL_META.git_push?.effect).toBe('class');
    expect(MISSION_TOOL_META.pr_open?.effect).toBe('class');
    expect(MISSION_TOOL_META.mission_status).toEqual({ effect: 'none' });
    expect(MISSION_TOOL_META.mission_define).toMatchObject({ effect: 'refuse' });
    expect(MISSION_TOOL_META.mission_report).toMatchObject({ effect: 'refuse' });
  });
});

describe('ownPrOf', () => {
  const row = (over: Record<string, unknown>) =>
    ({
      actionClass: 'pr_open',
      state: 'done',
      target: 'github:acme/app',
      resultJson: JSON.stringify({ number: 7, url: 'u', repo: 'acme/app' }),
      ...over,
    }) as never;
  const own = (rows: unknown[]) =>
    ownPrOf(() => rows as never[])({ missionId: 'm1', repo: 'acme/app', number: 7 });

  it('is true only for a done pr_open of this repo with that number', async () => {
    expect(await own([row({})])).toBe(true);
    expect(await own([])).toBe(false);
    expect(await own([row({ state: 'failed' })])).toBe(false);
    expect(await own([row({ actionClass: 'git_push' })])).toBe(false);
    expect(await own([row({ target: 'github:acme/other' })])).toBe(false);
    expect(await own([row({ resultJson: JSON.stringify({ number: 8 }) })])).toBe(false);
    expect(await own([row({ resultJson: 'not json' }), row({ resultJson: null })])).toBe(false);
  });
});

describe('createMissionSessionResolver: fail closed on a missing row', () => {
  const resolver = (key: string | null, goal: { origin: string } | null = null) =>
    createMissionSessionResolver({
      sessionKeyOf: async () => key,
      goal: () => goal as never,
      inert: async () => true,
      view: () => ({ getMission: () => null, findBacklogByGoalId: () => null }),
    });

  it('a goal: session whose goal row is missing is refused, not an ordinary session', async () => {
    // Fable probe G: this used to answer null, so the gate let every call through.
    await expect(resolver('goal:nope:attempt-1')('sid')).rejects.toBeInstanceOf(
      UnresolvedSessionError,
    );
  });

  it('a plain goal and a non-mission key stay null', async () => {
    expect(await resolver('goal:g1:attempt-1', { origin: 'web' })('sid')).toBeNull();
    expect(await resolver('web:chat')('sid')).toBeNull();
  });

  it('a missing session row throws only when the id itself is mission-shaped', async () => {
    // Fable probe H: an unknown session id (no row) used to pass the gate whatever it was.
    await expect(resolver(null)('mission:m1:report')).rejects.toBeInstanceOf(
      UnresolvedSessionError,
    );
    await expect(resolver(null)('goal:g1:attempt-1')).rejects.toBeInstanceOf(
      UnresolvedSessionError,
    );
    expect(await resolver(null)('9f2c-uuid')).toBeNull();
  });
});

describe('createSandboxExecPort', () => {
  const calls: Array<{ key: string; cmd: string; opts: unknown; ctx: unknown }> = [];
  const boxes = (manager: unknown): MissionBoxes => ({ managerFor: async () => manager as never });
  const manager = {
    capabilities: { stdin: true },
    async exec(key: string, cmd: string, opts: unknown, ctx: unknown) {
      calls.push({ key, cmd, opts, ctx });
      async function* chunks() {
        yield { stream: 'stdout' as const, data: 'hi' };
        yield { stream: 'exit' as const, code: 0 };
      }
      return { chunks: chunks() };
    },
  };
  const drain = async (it: AsyncIterable<unknown>) => {
    const out: unknown[] = [];
    for await (const c of it) out.push(c);
    return out;
  };

  it('maps teardown to the exec context and forwards only the options that are set', async () => {
    calls.length = 0;
    const port = createSandboxExecPort(boxes(manager));
    const out = await drain(
      port.exec('mission:m1', 'git status', { env: { A: '1' }, teardown: true, cwd: '/w' }),
    );
    expect(out).toEqual([
      { stream: 'stdout', data: 'hi' },
      { stream: 'exit', code: 0 },
    ]);
    expect(calls[0]).toMatchObject({
      key: 'mission:m1',
      cmd: 'git status',
      opts: { env: { A: '1' }, cwd: '/w' },
      ctx: { teardown: true },
    });
    expect(calls[0]?.opts).not.toHaveProperty('stdin');
    await drain(port.exec('mission:m1', 'x', { env: {} }));
    expect(calls[1]?.ctx).toEqual({ teardown: false });
    expect(await port.stdinSupported('mission:m1')).toBe(true);
  });

  it('a key that is not mission:<id>, or a mission with no box, throws and never falls back', async () => {
    const port = createSandboxExecPort(boxes(manager));
    await expect(drain(port.exec('goal:g1', 'x', { env: {} }))).rejects.toThrow(
      /mission_box_unavailable/,
    );
    const none = createSandboxExecPort(boxes(null));
    await expect(drain(none.exec('mission:m1', 'x', { env: {} }))).rejects.toThrow(
      /mission_box_unavailable/,
    );
  });
});

describe('ACP_TOOL_META', () => {
  it('a coding agent edits inside its box: the host file tools stay none for the ACP gate only', () => {
    for (const name of ['read_file', 'write_file', 'patch_file', 'search_files']) {
      expect(MISSION_TOOL_META[name], name).toEqual({ effect: 'refuse', code: 'host_fs' });
      expect(ACP_TOOL_META[name], name).toEqual({ effect: 'none' });
    }
    expect(ACP_TOOL_META.memory_read).toEqual(MISSION_TOOL_META.memory_read);
  });
});

describe('createMissionPosturePorts', () => {
  const engineer = { id: 'engineer' } as PersonalityConfig;
  const base = {
    personalities: { get: (id: string) => (id === 'engineer' ? engineer : undefined) },
    defaultSandboxProvider: async () => 'e2b',
  };
  const posture = (backend: string, sandboxProvider?: string) =>
    ({ backend, ...(sandboxProvider ? { sandboxProvider } : {}) }) as ExecutionPosture;

  it('with a loop host, the resolved posture decides', async () => {
    const ports = (p: ExecutionPosture | undefined) =>
      createMissionPosturePorts({
        ...base,
        routing: async () => ({}),
        executionPostureFor: () => p,
      });
    expect(await ports(posture('sandbox', 'e2b')).toolsInSandbox('engineer', 'e2b')).toBe(true);
    expect(await ports(posture('sandbox', 'daytona')).toolsInSandbox('engineer', 'e2b')).toBe(
      false,
    );
    expect(await ports(posture('local')).toolsInSandbox('engineer', 'e2b')).toBe(false);
    expect(await ports(undefined).toolsInSandbox('engineer', 'e2b')).toBeNull();
  });

  // G2: createWorkloadRoutedBackend sends a `goal:` exec to the personality's normal backend when
  // `goals` is not in `execution.sandbox.workloads`, which can be the host.
  it('goals missing from the workloads: tools are not in the box (posture_local)', async () => {
    const mk = (
      workloads: (() => Promise<readonly SandboxWorkloadKind[] | undefined>) | undefined,
    ) =>
      createMissionPosturePorts({
        ...base,
        routing: async () => ({}),
        executionPostureFor: () => posture('sandbox', 'e2b'),
        ...(workloads !== undefined ? { workloads } : {}),
      });
    expect(await mk(async () => ['chat', 'jobs']).toolsInSandbox('engineer', 'e2b')).toBe(false);
    expect(await mk(async () => ['goals']).toolsInSandbox('engineer', 'e2b')).toBe(true);
    // unset: the config default is all four kinds
    expect(await mk(async () => undefined).toolsInSandbox('engineer', 'e2b')).toBe(true);
    expect(await mk(undefined).toolsInSandbox('engineer', 'e2b')).toBe(true);
  });

  it('the routing branch applies the same workloads check', async () => {
    const ports = createMissionPosturePorts({
      ...base,
      personalities: { get: () => ({ id: 'engineer', sandbox: true }) as never },
      routing: async () => ({ provider: 'e2b', for: { engineer: 'sandbox' } }) as never,
      workloads: async () => ['chat'],
    });
    expect(await ports.toolsInSandbox('engineer', 'e2b')).toBe(false);
  });

  it('without a loop host, an unknown personality or unreadable routing fails closed (null)', async () => {
    const unreadable = createMissionPosturePorts({ ...base, routing: async () => null });
    expect(await unreadable.toolsInSandbox('engineer', 'e2b')).toBeNull();
    const unknown = createMissionPosturePorts({ ...base, routing: async () => ({}) });
    expect(await unknown.toolsInSandbox('nobody', 'e2b')).toBeNull();
  });
});

describe('createMissionActBinding', () => {
  const sandbox = { managerFor: () => ({}) as never };
  const drain = async (it: AsyncIterable<AgentEvent>) => {
    const out: AgentEvent[] = [];
    for await (const e of it) out.push(e);
    return out;
  };
  const args = (
    origin: string | undefined,
  ): Parameters<NonNullable<GoalRunnerConfig['runAttempt']>> => [
    'goal:g1:1',
    'go',
    { origin, abortSignal: new AbortController().signal, personalityId: 'engineer' } as never,
  ];

  it('registers the gate on the hooks at construction, answering {} until bound', async () => {
    const hooks = new DefaultHookRegistry();
    createMissionActBinding({ sandbox, hooks });
    const out = await hooks.fireModifying('before_tool_call', {
      sessionId: 's',
      toolCallId: 'c',
      toolName: 'terminal',
      args: {},
    });
    expect(out).toEqual({});
  });

  it('coding agents are exactly the names registerAcpJobRunners returned', () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    expect(b.codingAgents.has('claude')).toBe(false);
    expect(b.setCodingAgents(['claude'])).toEqual(['claude']);
    expect(b.codingAgents.has('claude')).toBe(true);
    expect(b.codingAgents.has('codex')).toBe(false);
  });

  it('a mission goal strips the host file tools (G1); other goals keep them', () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    const base = ['read_file', 'write_file', 'patch_file', 'search_files', 'terminal', 'run_code'];
    expect(b.toolset('mission:m1', base)).toEqual([
      'terminal',
      'run_code',
      'git_push',
      'pr_open',
      'pr_merge',
      'git_merge',
      'deploy',
      'rollback',
    ]);
    expect(b.toolset('web', base)).toEqual(base);
    expect(b.toolset(undefined, base)).toEqual(base);
  });

  it('a mission goal gets the mission tools added; other goals keep their toolset', () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    expect(b.toolset('mission:m1', ['terminal'])).toEqual([
      'terminal',
      'git_push',
      'pr_open',
      'pr_merge',
      'git_merge',
      'deploy',
      'rollback',
    ]);
    expect(b.toolset('web', ['read_file'])).toEqual(['read_file']);
    expect(b.toolset('mission:m1', undefined)).toBeUndefined();
  });

  it('before bind, a mission goal attempt is refused and never reaches the native loop', async () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    let ran = false;
    const wrapped = b.wrapAttempt(async function* () {
      ran = true;
      yield { type: 'done', text: '', turnCount: 0 } as AgentEvent;
    });
    const events = await drain(wrapped(...args('mission:m1')));
    expect(events).toMatchObject([{ type: 'error', code: 'mission_act_unbound' }]);
    expect(ran).toBe(false);
  });

  it('before bind, a queued mission ACP job is refused (mission_act_unbound), never run plainly', () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    const job = (over: Record<string, unknown>) =>
      ({ id: 'j1', parentSessionKey: 'goal:g1:attempt-1', label: 'x', ...over }) as never;
    // Fable probe 1: this used to return null, so the runner took its non-mission path.
    expect(() => b.acp.resolve(job({ label: 'mission' }))).toThrow(/mission_act_unbound/);
    expect(() =>
      b.acp.resolve(job({ childSessionKey: 'goal:g1:attempt-1:job:mission:ab12' })),
    ).toThrow(/mission_act_unbound/);
    // An ordinary job resolves to no mission, before or after bind.
    expect(b.acp.resolve(job({ childSessionKey: 'goal:g1:attempt-1:job:abcd' }))).toBeNull();
  });

  it('boots the background executor only after composeLoopMissions has bound the Act path', () => {
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'build-agent-loop.ts'),
      'utf8',
    );
    const compose = src.indexOf('composeLoopMissions(\n');
    const start = src.indexOf('backgroundExecutor?.start()');
    expect(compose).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(compose);
    expect(src).not.toMatch(/backgroundExecutor\.start\(\)/);
  });

  it('any other goal runs the native attempt untouched', async () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    const wrapped = b.wrapAttempt(async function* () {
      yield { type: 'done', text: 'ok', turnCount: 1 } as AgentEvent;
    });
    expect(await drain(wrapped(...args('web')))).toMatchObject([{ type: 'done' }]);
  });
});
