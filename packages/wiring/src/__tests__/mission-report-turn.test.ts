// plan missions Task 1.8 (D19): the report turn is a plain turn on the owning personality with no
// tools. Its system prompt is the personality's prefix, byte for byte; the facts are the user message.

import { AgentLoop, DefaultPersonalityRegistry, DefaultToolRegistry } from '@ethosagent/core';
import {
  c2PatternCheck,
  DOWNGRADE_REJECTION_MESSAGE,
  INJECTION_DEFENSE_PRELUDE,
  resolveDowngradedTools,
  sanitize,
  shortPatternCheck,
  wrapUntrusted,
} from '@ethosagent/safety-injection';
import { detectSecrets, redactPii, redactString } from '@ethosagent/safety-redact';
import { defaultAlwaysDeny, ScopedStorage } from '@ethosagent/storage-fs';
import type {
  AgentSafety,
  CompletionChunk,
  CompletionOptions,
  LLMProvider,
  Message,
  Tool,
  ToolDefinitionLite,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionReportTurn } from '../mission-report-turn';

interface Seen {
  system: string;
  tools: ToolDefinitionLite[];
  messages: Message[];
}

function capturingLLM(seen: Seen[]): LLMProvider {
  return {
    name: 'capture',
    model: 'mock-model',
    maxContextTokens: 200_000,
    supportsCaching: false,
    supportsThinking: false,
    async *complete(
      messages: Message[],
      tools: ToolDefinitionLite[],
      opts: CompletionOptions,
    ): AsyncIterable<CompletionChunk> {
      seen.push({ system: JSON.stringify(opts.system ?? null), tools, messages });
      yield { type: 'text_delta', text: 'ok' };
      yield { type: 'done', finishReason: 'end_turn' };
    },
    async countTokens() {
      return 1;
    },
  };
}

const safety = (): AgentSafety => ({
  injection: {
    prelude: INJECTION_DEFENSE_PRELUDE,
    downgradeRejectionMessage: DOWNGRADE_REJECTION_MESSAGE,
    sanitize,
    wrapUntrusted,
    shortPatternCheck,
    c2PatternCheck,
    resolveDowngradedTools,
  },
  redaction: { redactPii, redactString, detectSecrets },
  scopedStorageFactory: (base, scope) =>
    new ScopedStorage(base, { ...scope, alwaysDeny: defaultAlwaysDeny() }),
  approvalPosture: { kind: 'ungated', reason: 'test fixture — no approval policy' },
});

const plainTool = (name: string, extra: Partial<Tool> = {}): Tool => ({
  name,
  description: `tool ${name}`,
  schema: { type: 'object' },
  capabilities: {},
  execute: async () => ({ ok: true, value: 'ok' }),
  ...extra,
});

function setup() {
  const seen: Seen[] = [];
  const personalities = new DefaultPersonalityRegistry();
  personalities.define({ id: 'engineer', name: 'Engineer', toolset: ['read_file', 'web_search'] });
  const tools = new DefaultToolRegistry();
  tools.register(plainTool('read_file'));
  tools.register(plainTool('web_search'));
  tools.register(plainTool('always_here', { alwaysInclude: true }));
  tools.register(plainTool('mcp__srv__lookup'));
  const loop = new AgentLoop({ llm: capturingLLM(seen), tools, personalities, safety: safety() });
  return { seen, loop, tools };
}

describe('createMissionReportTurn', () => {
  it('sends the personality prompt prefix unchanged, the facts as the user message, and no tools', async () => {
    const { seen, loop, tools } = setup();
    for await (const _ of loop.run('hello', {
      personalityId: 'engineer',
      sessionKey: 'cli:plain',
    })) {
      // drain
    }
    const port = createMissionReportTurn({
      loop,
      registeredTools: () => tools.getAvailable().map((t) => t.name),
    });
    const events: string[] = [];
    for await (const e of port.runTurn({
      personalityId: 'engineer',
      sessionKey: 'mission:m1:report:r1',
      userId: 'mission:m1',
      text: 'FACTS: shipped a thing',
      roomAudience: 'private',
    })) {
      events.push(e.type);
    }
    expect(events.at(-1)).toBe('done');
    const [plain, report] = seen;
    if (!plain || !report) throw new Error('expected two LLM requests');
    expect(plain.tools.map((t) => t.name).sort()).toEqual(
      ['always_here', 'read_file', 'web_search'].sort(),
    );
    // The prefix is the plain turn's, byte for byte.
    expect(report.system).toBe(plain.system);
    expect(report.system).not.toContain('FACTS');
    // The facts are the first user message; nothing else is sent.
    // (the captured array also holds the reply the loop appended after the request)
    expect(report.messages.filter((m) => m.role === 'user')).toEqual([
      { role: 'user', content: 'FACTS: shipped a thing' },
    ]);
    // No tools at all: not the toolset, not an always-included one, not an MCP one.
    expect(report.tools).toEqual([]);
  });
});
