// plan missions Task 1.8 (D19): the report turn is a plain turn on the owning personality with no
// tools. Its system prompt is the personality's prefix, byte for byte; the facts are the user message.

import {
  AgentLoop,
  DefaultHookRegistry,
  DefaultPersonalityRegistry,
  DefaultToolRegistry,
  InMemorySessionStore,
  turnWasShared,
} from '@ethosagent/core';
import { evaluateEligibility } from '@ethosagent/memory-capture';
import { MarkdownFileMemoryProvider } from '@ethosagent/memory-markdown';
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
import { defaultAlwaysDeny, InMemoryStorage, ScopedStorage } from '@ethosagent/storage-fs';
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
import { composeFirstContact, GET_TO_KNOW_YOU_SKILL } from '../first-contact';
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
      abortSignal: new AbortController().signal,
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

describe('report turn: tools and learners', () => {
  it('does not offer a plugin or MCP tool the personality allows', async () => {
    const seen: Seen[] = [];
    const personalities = new DefaultPersonalityRegistry();
    personalities.define({
      id: 'engineer',
      name: 'Engineer',
      toolset: ['read_file'],
      mcp_servers: ['srv'],
      plugins: ['p1'],
    });
    const tools = new DefaultToolRegistry();
    tools.register(plainTool('read_file'));
    tools.register(plainTool('mcp__srv__lookup'));
    tools.register(plainTool('plug_search'), { pluginId: 'p1' });
    const loop = new AgentLoop({ llm: capturingLLM(seen), tools, personalities, safety: safety() });
    for await (const _ of loop.run('hi', { personalityId: 'engineer', sessionKey: 'cli:a' })) {
      // drain
    }
    const port = createMissionReportTurn({
      loop,
      registeredTools: () => tools.getAvailable().map((t) => t.name),
    });
    for await (const _ of port.runTurn({
      personalityId: 'engineer',
      sessionKey: 'mission:m1:report:r1:a1',
      abortSignal: new AbortController().signal,
      text: 'facts',
      roomAudience: 'private',
    })) {
      // drain
    }
    const [plain, report] = seen;
    // The allowed tools are offered on an ordinary turn, so the empty list below is the port's doing.
    expect(plain?.tools.map((t) => t.name).sort()).toEqual(
      ['mcp__srv__lookup', 'plug_search', 'read_file'].sort(),
    );
    expect(report?.tools).toEqual([]);
  });

  it('report sessions feed no learner and no first-contact line reaches the prompt', async () => {
    const systems: string[] = [];
    const personalities = new DefaultPersonalityRegistry();
    personalities.define({
      id: 'friend',
      name: 'Friend',
      skills: { global_ingest: { allow: [GET_TO_KNOW_YOU_SKILL] } },
    });
    const memory = new MarkdownFileMemoryProvider({
      dir: '/ethos',
      storage: new InMemoryStorage(),
    });
    const hooks = new DefaultHookRegistry();
    const loop = new AgentLoop({
      llm: {
        ...capturingLLM([]),
        async *complete(_m, _t, opts) {
          systems.push(JSON.stringify(opts.system ?? null));
          yield { type: 'text_delta', text: 'ok' };
          yield { type: 'done', finishReason: 'end_turn' };
        },
      },
      tools: new DefaultToolRegistry(),
      hooks,
      session: new InMemorySessionStore(),
      memory,
      personalities,
      injectors: [composeFirstContact({ memory, personalities, hooks })],
      safety: safety(),
    });
    // Control: an owner turn that carries a userId does get the line, so the injector is live here.
    for await (const _ of loop.run('hello there', {
      personalityId: 'friend',
      sessionKey: 'telegram:bot:alice',
      userId: 'u-alice',
      roomAudience: 'private',
    })) {
      // drain
    }
    expect(systems[0]).toContain('First contact');

    const port = createMissionReportTurn({ loop, registeredTools: () => [] });
    const key = 'mission:m1:report:r1:a1';
    for await (const _ of port.runTurn({
      personalityId: 'friend',
      sessionKey: key,
      abortSignal: new AbortController().signal,
      text: 'Facts for a report on the mission, long enough to pass any length gate.',
      roomAudience: 'private',
    })) {
      // drain
    }
    expect(systems[1]).not.toContain('First contact');

    // No learner reads the session: memory capture refuses the key, `turnWasShared` is true.
    expect(
      evaluateEligibility({
        sessionKey: key,
        initialPrompt: 'Facts for a report on the mission, long enough to pass any length gate.',
        finalText: 'ok',
        isDryRun: false,
        minUserChars: 5,
      }),
    ).toEqual({ eligible: false, reason: 'mission-session' });
    expect(turnWasShared({ key })).toBe(true);
  });
});

// MSN-002: a report turn runs `private` for the owner's chat, so the loop would prefetch personality
// memory into the prompt; `createMissionReportTurn` sets skipMemoryPrefetch so it does not.
describe('report turn: memory', () => {
  it('passes skipMemoryPrefetch', async () => {
    let opts: Record<string, unknown> = {};
    const port = createMissionReportTurn({
      loop: {
        run: (_t, o) => {
          opts = { ...o };
          return (async function* () {})();
        },
      },
      registeredTools: () => [],
    });
    for await (const _ of port.runTurn({
      personalityId: 'engineer',
      sessionKey: 'mission:m1:report:r1:a1',
      abortSignal: new AbortController().signal,
      text: 'facts',
      roomAudience: 'private',
    })) {
      // drain
    }
    expect(opts.skipMemoryPrefetch).toBe(true);
    // No AGENTS.md / CLAUDE.md from the host cwd (`skip-project-context.test.ts`).
    expect(opts.skipProjectContext).toBe(true);
  });
});
