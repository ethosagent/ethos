// A screenshot's base64 must not ride the observability copy of the request (`before_llm_call`,
// `after_llm_call`, the request dump store) when `storeLlmPayloads` is 'full': hosted plugins get it
// over IPC and the dump store persists it. The model still receives the image.

import type { AfterLLMCallPayload, BeforeLLMCallPayload, Message } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../agent-loop';
import { hookMessages } from '../agent-loop/result-images';
import { InMemorySessionStore } from '../defaults/in-memory-session';
import { DefaultHookRegistry } from '../hook-registry';
import { DefaultToolRegistry } from '../tool-registry';
import { createTestSafety } from './helpers/test-safety';

const IMG = 'QUJDREVGR0hJSktMTU5PUA==';

describe('hookMessages', () => {
  it('replaces image blocks by a placeholder in a copy and never mutates the input', () => {
    const block = {
      type: 'image' as const,
      mediaType: 'image/png' as const,
      data: IMG,
      filename: 'desktop-1-2.png',
    };
    const messages: Message[] = [
      { role: 'user', content: 'hi' },
      { role: 'user', content: [{ type: 'text', text: 'see' }, block] },
    ];
    const out = hookMessages(messages);
    expect(JSON.stringify(out)).not.toContain(IMG);
    expect(JSON.stringify(out)).toContain('[image image/png 16B desktop-1-2.png]');
    expect(out[0]).toBe(messages[0]);
    expect(block.data).toBe(IMG);
    expect(JSON.stringify(messages)).toContain(IMG);
  });
});

describe('observability copy of the LLM request', () => {
  it('carries no image base64, while the next model call still does', async () => {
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
          images: [{ mediaType: 'image/png' as const, data: IMG, filename: 'd-1.png' }],
        };
      },
    });
    const hooks = new DefaultHookRegistry();
    const before: BeforeLLMCallPayload[] = [];
    const after: AfterLLMCallPayload[] = [];
    hooks.registerVoid('before_llm_call', async (p) => {
      before.push(p);
    });
    hooks.registerVoid('after_llm_call', async (p) => {
      after.push(p);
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
    // biome-ignore lint/complexity/useLiteralKeys: `personalities` is private; bracket-string is the TS escape hatch for test access
    loop['personalities'].define({
      id: 'obs-test',
      name: 'ObsTest',
      safety: { observability: { storeLlmPayloads: 'full' } },
    });
    for await (const _ of loop.run('go', {
      sessionKey: 'cli:payload-images',
      personalityId: 'obs-test',
    })) {
      // drain
    }
    expect(before).toHaveLength(2);
    expect(before[1]?.messages).toBeDefined();
    expect(JSON.stringify(before)).not.toContain(IMG);
    expect(JSON.stringify(after)).not.toContain(IMG);
    expect(JSON.stringify(before[1]?.messages)).toContain('[image image/png');
    expect(JSON.stringify(captured[1])).toContain(IMG);
  });
});
