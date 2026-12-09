// Task 2.1: a refused mission call is in the audit trail before the error returns, the tool does
// not run, the loop persists an error tool_result, and exactly one event is written. Drives a REAL
// AgentLoop with the real grant gate, guard, charter service and MissionAudit (enforcer:
// createMissionGrantGate in act/grant-gate.ts; the loop rule is agent-loop.md, "before_tool_call
// must prevent execution").
import {
  AgentLoop,
  DefaultHookRegistry,
  DefaultToolRegistry,
  InMemorySessionStore,
} from '@ethosagent/core';
import type { AgentEvent, CompletionChunk, LLMProvider, ToolResult } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createTestSafety } from '../../../../packages/core/src/__tests__/helpers/test-safety';
import { createMissionGrantGate } from '../act/grant-gate';
import { MissionActGuard } from '../act/guard';
import { STATIC_TOOL_META } from '../act/tool-meta';
import { activation, charterDoc, makeService, OWNER, yamlOf } from './fixtures';

function scriptedLLM(toolName: string, input: unknown): LLMProvider {
  let calls = 0;
  return {
    name: 'scripted',
    model: 'mock-model',
    maxContextTokens: 200_000,
    supportsCaching: false,
    supportsThinking: false,
    async *complete(): AsyncIterable<CompletionChunk> {
      calls++;
      if (calls === 1) {
        yield { type: 'tool_use_start', toolCallId: 't1', toolName };
        yield { type: 'tool_use_end', toolCallId: 't1', inputJson: JSON.stringify(input) };
        yield { type: 'done', finishReason: 'tool_use' };
        return;
      }
      yield { type: 'text_delta', text: 'done' };
      yield { type: 'done', finishReason: 'end_turn' };
    },
    async countTokens() {
      return 1;
    },
  };
}

async function setup() {
  const made = makeService();
  const yaml = yamlOf(
    charterDoc({
      id: 'm1',
      level: 1,
      workspace: { provider: 'e2b' },
      grant: { github: { org: 'acme', repos: ['site'] } },
    }),
  );
  const saved = await made.service.save({ yaml, actor: OWNER });
  if (!saved.ok) throw new Error(saved.message);
  made.machine.transition('m1', activation(made, 'm1'), OWNER.id);
  const guard = new MissionActGuard({
    store: made.store,
    charters: made.service,
    constitution: async () => ({ missions: { enabled: true, maxLevel: 4 } }),
    posture: async () => ({ ok: true }),
    maxAvailableLevel: 4,
    now: () => new Date('2026-12-02T00:00:00Z'),
    timeZone: () => 'UTC',
  });
  const session = new InMemorySessionStore();
  const hooks = new DefaultHookRegistry();
  hooks.registerModifying(
    'before_tool_call',
    createMissionGrantGate({
      sessionMission: async (id) => {
        const row = await session.getSession(id);
        return row?.key.startsWith('goal:g1:') ? 'm1' : null;
      },
      guard,
      meta: STATIC_TOOL_META,
      contained: () => true,
      audit: made.audit,
    }),
  );
  const executed: unknown[] = [];
  const tools = new DefaultToolRegistry();
  for (const name of ['terminal', 'write_file']) {
    tools.register({
      name,
      description: name,
      schema: { type: 'object' },
      capabilities: {},
      async execute(args): Promise<ToolResult> {
        executed.push({ name, args });
        return { ok: true, value: 'ran' };
      },
    });
  }
  const run = async (toolName: string, input: unknown, sessionKey: string) => {
    const loop = new AgentLoop({
      llm: scriptedLLM(toolName, input),
      tools,
      hooks,
      session,
      safety: createTestSafety(),
    });
    const events: AgentEvent[] = [];
    for await (const e of loop.run('go', { sessionKey })) events.push(e);
    return events;
  };
  return { made, executed, session, run };
}

// Limitation: this file does not assert that a refused call writes no action-ledger row. The
// fixture store (`FakeStore` in fixtures.ts) has no ledger, and `MissionGrantGateDeps`
// (act/grant-gate.ts) has no ledger port, so the gate cannot write one; a real-ledger pin belongs
// with the Task 2.2/2.5 handlers that do write intents.
const blocked = (made: Awaited<ReturnType<typeof setup>>['made']) =>
  made.store.events.filter((e) => e.kind === 'tool_blocked');

describe('a refused mission call', () => {
  it('skips execution, persists an error tool_result, and leaves exactly one tool_blocked event', async () => {
    const { made, executed, session, run } = await setup();
    await run('terminal', { command: 'git push origin main' }, 'goal:g1:1');
    expect(executed).toEqual([]);
    const events = blocked(made);
    expect(events).toHaveLength(1);
    expect(events[0]?.actor).toBe('mission:m1');
    expect(JSON.parse(events[0]?.payloadJson ?? '{}')).toMatchObject({
      tool: 'terminal',
      code: 'use_mission_tool',
      gate: 'grant',
    });
    const s = await session.getSessionByKey('goal:g1:1');
    const msgs = await session.getMessages(s?.id ?? '');
    const result = msgs.find((m) => m.role === 'tool_result');
    expect(result?.toolCallId).toBe('t1');
    expect(result?.content).toContain('out of mission grant: use_mission_tool');
  });

  it('runs an in-grant local call and writes no event', async () => {
    const { made, executed, run } = await setup();
    await run('terminal', { command: 'pnpm test' }, 'goal:g1:1');
    expect(executed).toHaveLength(1);
    expect(blocked(made)).toEqual([]);
  });

  it('refuses everything once the mission is paused', async () => {
    const { made, executed, run } = await setup();
    made.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'x' } },
      OWNER.id,
    );
    await run('write_file', { path: 'a' }, 'goal:g1:1');
    expect(executed).toEqual([]);
    const events = blocked(made);
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]?.payloadJson ?? '{}').code).toBe(
      'mission_not_actionable:mission_paused',
    );
  });

  it('does not touch a chat session', async () => {
    const { made, executed, run } = await setup();
    await run('terminal', { command: 'git push origin main' }, 'cli:chat');
    expect(executed).toHaveLength(1);
    expect(blocked(made)).toEqual([]);
  });
});
