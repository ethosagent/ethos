// Task 2.4b: the order of an ACP tool call's gates for a mission job is personality deny rules and
// toolset first (createPersonalityGate), then the mission grant (createMissionAcpGate), then the
// router. Enforcer: createMissionAcpWrap + AcpJobRunner.streamMission, which composes them.
// The grant decision itself is pinned in extensions/mission-runner/src/__tests__/mission-acp-gate.test.ts.

import { DefaultJobRunnerRegistry } from '@ethosagent/core';
import { AcpJobRunner, createPersonalityGate } from '@ethosagent/execution-coding-agents';
import type { Mission, MissionCharter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionAcpWrap, registerAcpJobRunners } from '../register-acp-job-runners';

const OPTIONS = [
  { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
  { optionId: 'deny', name: 'Deny', kind: 'reject_once' as const },
];
const request = (command: string) => ({
  requestId: 'r1',
  jobId: 'job1',
  sessionId: 's1',
  toolCallId: 'tc1',
  kind: 'execute',
  toolName: 'Bash',
  digest: command,
  rawInput: { command },
  options: OPTIONS,
});

function gates(denyRules: string[], paused?: (missionId: string, cls: string) => boolean) {
  const events: Array<{ payload: Record<string, unknown> }> = [];
  const reached: string[] = [];
  const guardCalls: string[] = [];
  const wrap = createMissionAcpWrap({
    guard: {
      check: async (id: string) => {
        guardCalls.push(id);
        return {
          ok: true as const,
          mission: { id, level: 1 } as unknown as Mission,
          charter: { grant: {} } as unknown as MissionCharter,
        };
      },
    },
    meta: {
      terminal: {
        effect: 'class',
        classOf: (args: Record<string, unknown>) =>
          String(args.command).includes('git push')
            ? { refuse: 'use_mission_tool' }
            : { class: 'workspace', target: 'shell' },
      },
    },
    ...(paused ? { paused } : {}),
    audit: {
      append: (e) => {
        events.push(e as never);
        return {} as never;
      },
    },
  });
  const inner = async (req: { digest: string }) => {
    reached.push(req.digest);
    return { outcome: 'selected' as const, optionId: 'allow' };
  };
  const gate = createPersonalityGate(wrap(inner, 'm1'), {
    id: 'scribe',
    safety: { denyRules },
  });
  return { gate, events, reached, guardCalls };
}

describe('mission ACP gate order', () => {
  it('a deny rule refuses first: the grant is never consulted and nothing is logged by the mission gate', async () => {
    const { gate, events, reached, guardCalls } = gates(['rm -rf']);
    expect(await gate(request('rm -rf build'))).toEqual({ outcome: 'selected', optionId: 'deny' });
    expect(guardCalls).toEqual([]);
    expect(events).toEqual([]);
    expect(reached).toEqual([]);
  });

  it('past the deny rules, an out-of-grant call is refused and logged tool_blocked', async () => {
    const { gate, events, reached } = gates(['rm -rf']);
    expect(await gate(request('git push origin main'))).toEqual({
      outcome: 'selected',
      optionId: 'deny',
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ code: 'use_mission_tool', gate: 'acp' });
    expect(reached).toEqual([]);
  });

  it('a class the circuit breaker paused is refused class_paused_by_breaker (the wrap takes `paused`)', async () => {
    const { gate, events, reached } = gates([], (_id, cls) => cls === 'workspace');
    expect(await gate(request('pnpm test'))).toEqual({ outcome: 'selected', optionId: 'deny' });
    expect(events[0]?.payload).toMatchObject({ code: 'class_paused_by_breaker', gate: 'acp' });
    expect(reached).toEqual([]);
  });

  it('a call inside both reaches the router gate', async () => {
    const { gate, reached } = gates(['rm -rf']);
    expect(await gate(request('pnpm test'))).toEqual({ outcome: 'selected', optionId: 'allow' });
    expect(reached).toEqual(['pnpm test']);
  });
});

describe('registerAcpJobRunners passes the mission deps through', () => {
  it('registers a runner that carries them', async () => {
    const jobRunners = new DefaultJobRunnerRegistry();
    const withMission = await registerAcpJobRunners({
      jobRunners,
      acpAgents: { claude: { command: 'agent', image: 'img' } },
      backend: { mountsFor: () => [], isAvailable: async () => true },
      resolvePersonality: () => undefined,
      ethosHome: '/h',
      cwd: '/c',
      gate: async () => ({ outcome: 'cancelled' }),
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        child() {
          return this;
        },
      },
      mission: {
        resolve: () => null,
        canStart: async () => ({ ok: true }),
        wrapGate: (inner) => inner,
        port: { exec: () => (async function* () {})(), stdinSupported: async () => true },
      },
    });
    expect(jobRunners.get('claude')).toBeInstanceOf(AcpJobRunner);
    // The names a mission may bind as coding agents: only runners that carry the mission deps.
    expect(withMission).toEqual(['claude']);
    const without = await registerAcpJobRunners({
      jobRunners: new DefaultJobRunnerRegistry(),
      acpAgents: { gemini: { command: 'agent', image: 'img' } },
      backend: { mountsFor: () => [], isAvailable: async () => true },
      resolvePersonality: () => undefined,
      ethosHome: '/h',
      cwd: '/c',
      gate: async () => ({ outcome: 'cancelled' }),
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        child() {
          return this;
        },
      },
    });
    expect(without).toEqual([]);
  });
});
