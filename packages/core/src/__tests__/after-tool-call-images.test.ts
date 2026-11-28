// plan 08 D7 — a tool result's `images` (multi-MB base64) must not ride the
// `after_tool_call` hook payload (hosted plugins get it over IPC, audit hooks
// persist it), while the model still receives the image.

import type { AfterToolCallPayload, Message } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../agent-loop';
import { InMemorySessionStore } from '../defaults/in-memory-session';
import { DefaultHookRegistry } from '../hook-registry';
import { DefaultToolRegistry } from '../tool-registry';
import { createTestSafety } from './helpers/test-safety';

describe('after_tool_call payload', () => {
  it('omits ToolResult.images but the next LLM call still carries the image', async () => {
    const registry = new DefaultToolRegistry();
    registry.register({
      name: 'shot',
      description: 'shot',
      schema: { type: 'object' },
      capabilities: {},
      async execute() {
        return {
          ok: true as const,
          value: 'captured',
          images: [{ mediaType: 'image/png' as const, data: 'AAAA', filename: 'd-1.png' }],
        };
      },
    });
    const hooks = new DefaultHookRegistry();
    const seen: AfterToolCallPayload[] = [];
    hooks.registerVoid('after_tool_call', async (payload) => {
      seen.push(payload);
    });
    const captured: Message[][] = [];
    let call = 0;
    const loop = new AgentLoop({
      llm: {
        name: 'scripted',
        model: 'm',
        maxContextTokens: 200_000,
        supportsCaching: false,
        supportsThinking: false,
        capabilities: {
          streaming: true,
          toolCalling: true,
          parallelToolCalls: true,
          visionImages: true,
          visionDocuments: false,
          thinking: false,
          promptCaching: false,
          cacheBreakpoints: false,
          systemPromptStyle: 'top-level',
          tokenCounting: 'estimated',
          contractVersion: 1,
        },
        async *complete(messages: Message[]) {
          captured.push(JSON.parse(JSON.stringify(messages)));
          call++;
          if (call === 1) {
            yield { type: 'tool_use_start', toolCallId: 't1', toolName: 'shot' };
            yield { type: 'tool_use_end', toolCallId: 't1', inputJson: '{}' };
            yield { type: 'done', finishReason: 'tool_use' };
            return;
          }
          yield { type: 'text_delta', text: 'ok' };
          yield { type: 'done', finishReason: 'end_turn' };
        },
        async countTokens() {
          return 1;
        },
      },
      tools: registry,
      session: new InMemorySessionStore(),
      safety: createTestSafety(),
      hooks,
    });
    for await (const _ of loop.run('go', { sessionKey: 'cli:hook-images' })) {
      // drain
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]?.result).toMatchObject({ ok: true, value: 'captured' });
    expect(JSON.stringify(seen[0])).not.toContain('AAAA');
    expect(seen[0]?.result).not.toHaveProperty('images');
    expect(JSON.stringify(captured[1])).toContain('"filename":"d-1.png"');
  });
});
