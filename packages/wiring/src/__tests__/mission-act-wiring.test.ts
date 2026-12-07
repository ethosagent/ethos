// Task 2.5c: the pure pieces of the mission Act wiring (mission-act-wiring.ts) and the late-bound
// binding (mission-act-binding.ts). The composed path is pinned by mission-act-e2e.test.ts.

import { DefaultHookRegistry } from '@ethosagent/core';
import type { GoalRunnerConfig } from '@ethosagent/goal-runner';
import type { AgentEvent, ExecutionPosture, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionActBinding } from '../mission-act-binding';
import {
  createMissionPosturePorts,
  goalOfSessionKey,
  MISSION_TOOL_META,
  missionTagOf,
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

  it('a mission goal gets git_push and pr_open added; other goals keep their toolset', () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    expect(b.toolset('mission:m1', ['read_file'])).toEqual(['read_file', 'git_push', 'pr_open']);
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

  it('any other goal runs the native attempt untouched', async () => {
    const b = createMissionActBinding({ sandbox, hooks: new DefaultHookRegistry() });
    const wrapped = b.wrapAttempt(async function* () {
      yield { type: 'done', text: 'ok', turnCount: 1 } as AgentEvent;
    });
    expect(await drain(wrapped(...args('web')))).toMatchObject([{ type: 'done' }]);
  });
});
