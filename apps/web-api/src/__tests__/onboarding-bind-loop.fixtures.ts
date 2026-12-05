// Loop fixtures for onboarding-bind-loop.test.ts: a scripted tool-calling LLM, a real
// AgentLoop with a `probe` tool, and drain/wait helpers. Moved out unchanged to hold the
// test file under the source-size gate.
import { type AgentEvent, AgentLoop, DefaultToolRegistry } from '@ethosagent/core';
import type { SQLiteSessionStore } from '@ethosagent/session-sqlite';
import type { AgentSafety, CompletionChunk, LLMProvider, Tool } from '@ethosagent/types';

/** Every turn asks for `probe` once, then finishes. */
function toolCallingLLM(): LLMProvider {
  let calls = 0;
  return {
    name: 'scripted',
    model: 'mock-model',
    maxContextTokens: 200_000,
    supportsCaching: false,
    supportsThinking: false,
    async *complete(): AsyncIterable<CompletionChunk> {
      calls++;
      if (calls % 2 === 1) {
        yield { type: 'tool_use_start', toolCallId: `c-${calls}`, toolName: 'probe' };
        yield { type: 'tool_use_end', toolCallId: `c-${calls}`, inputJson: '{}' };
        yield { type: 'done', finishReason: 'tool_use' };
        return;
      }
      yield { type: 'text_delta', text: 'ok' };
      yield { type: 'done', finishReason: 'end_turn' };
    },
    async countTokens() {
      return 1;
    },
  };
}

function noopSafety(): AgentSafety {
  return {
    injection: {
      prelude: '',
      downgradeRejectionMessage: 'downgraded',
      sanitize: (c) => c,
      wrapUntrusted: ({ content }) => ({ content, strippedTokens: 0 }),
      shortPatternCheck: () => ({ containsInstructions: false, hits: [] }),
      c2PatternCheck: () => ({ containsInstructions: false }),
      resolveDowngradedTools: () => new Set(),
    },
    redaction: { redactPii: (t) => t, redactString: (t) => t, detectSecrets: () => [] },
    scopedStorageFactory: (base) => base,
    approvalPosture: { kind: 'ungated', reason: 'onboarding bind test' },
  };
}

export function realLoop(
  session: SQLiteSessionStore,
  extraTools: Tool[] = [],
): { loop: AgentLoop; probeRuns: () => number } {
  let runs = 0;
  const tools = new DefaultToolRegistry();
  for (const t of extraTools) tools.register(t);
  tools.register({
    name: 'probe',
    description: 'counts its runs',
    schema: { type: 'object' },
    capabilities: {},
    async execute() {
      runs++;
      return { ok: true, value: 'probed' };
    },
  });
  const loop = new AgentLoop({ llm: toolCallingLLM(), safety: noopSafety(), session, tools });
  return { loop, probeRuns: () => runs };
}

export async function drain(loop: AgentLoop, sessionKey: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const e of loop.run('go', { sessionKey })) events.push(e);
  return events;
}

export async function waitFor(check: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}
