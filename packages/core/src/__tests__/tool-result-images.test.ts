// plan 08 D7/D8 — a tool's `ToolResult.images` reach the model as `image`
// blocks after every `tool_result` block of the batch (processTools), gated on
// the turn's native vision, capped at VISION_IMAGE_MAX_BYTES, and never
// persisted into session rows.

import type {
  AgentEvent,
  CompletionChunk,
  LLMProvider,
  Message,
  ProviderCapabilities,
  SteerEntry,
  SteerSink,
  Tool,
  ToolResult,
} from '@ethosagent/types';
import { VISION_IMAGE_MAX_BYTES } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../agent-loop';
import { InMemorySessionStore } from '../defaults/in-memory-session';
import { DefaultToolRegistry } from '../tool-registry';
import { createTestSafety } from './helpers/test-safety';

type Img = NonNullable<Extract<ToolResult, { ok: true }>['images']>[number];

const B64 = 'aGVsbG8=';

function img(filename: string, data = B64): Img {
  return { mediaType: 'image/png', data, filename };
}

function imageTool(name: string, images: Img[]): Tool {
  return {
    name,
    description: `${name} tool`,
    schema: { type: 'object' },
    capabilities: {},
    async execute(): Promise<ToolResult> {
      return { ok: true, value: `${name} ok [screenshot: ${name}]`, images };
    },
  };
}

const VISION: ProviderCapabilities = {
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
};

function llm(
  calls: Array<{ id: string; name: string }>,
  captured: Message[][],
  capabilities: ProviderCapabilities | undefined,
  onFirst?: () => void,
): LLMProvider {
  let i = 0;
  return {
    name: 'scripted',
    model: 'mock-model',
    maxContextTokens: 200_000,
    supportsCaching: false,
    supportsThinking: false,
    ...(capabilities ? { capabilities } : {}),
    async *complete(messages: Message[]): AsyncGenerator<CompletionChunk> {
      captured.push(JSON.parse(JSON.stringify(messages)));
      const step = i++;
      if (step === 0) {
        onFirst?.();
        for (const tc of calls) {
          yield { type: 'tool_use_start', toolCallId: tc.id, toolName: tc.name };
          yield { type: 'tool_use_end', toolCallId: tc.id, inputJson: '{}' };
        }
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

async function drain(gen: AsyncGenerator<AgentEvent>): Promise<void> {
  for await (const _ of gen) {
    // drained to exhaustion
  }
}

async function runWith(opts: {
  tools: Tool[];
  calls: Array<{ id: string; name: string }>;
  capabilities?: ProviderCapabilities | undefined;
  steer?: SteerSink;
  onFirst?: () => void;
}) {
  const captured: Message[][] = [];
  const session = new InMemorySessionStore();
  const registry = new DefaultToolRegistry();
  for (const t of opts.tools) registry.register(t);
  const loop = new AgentLoop({
    llm: llm(opts.calls, captured, opts.capabilities, opts.onFirst),
    tools: registry,
    session,
    safety: createTestSafety(),
  });
  await drain(
    loop.run('go', {
      sessionKey: 'cli:img',
      ...(opts.steer ? { steerSink: opts.steer } : {}),
    }),
  );
  return { captured, session };
}

function lastUserBlocks(call: Message[] | undefined) {
  const last = call?.at(-1);
  if (!last || !Array.isArray(last.content)) throw new Error('no block-content tail message');
  return last.content;
}

describe('ToolResult.images → image blocks (D7)', () => {
  it('one tool, one image → [tool_result, image]', async () => {
    const { captured } = await runWith({
      tools: [imageTool('shot', [img('a.png')])],
      calls: [{ id: 't1', name: 'shot' }],
      capabilities: VISION,
    });
    const blocks = lastUserBlocks(captured[1]);
    expect(blocks.map((b) => b.type)).toEqual(['tool_result', 'image']);
    expect(blocks[1]).toMatchObject({ type: 'image', data: B64, filename: 'a.png' });
  });

  it('two tools in one batch → all tool_results first, then the images in order', async () => {
    const { captured } = await runWith({
      tools: [imageTool('a', [img('a.png')]), imageTool('b', [img('b.png')])],
      calls: [
        { id: 'ta', name: 'a' },
        { id: 'tb', name: 'b' },
      ],
      capabilities: VISION,
    });
    const blocks = lastUserBlocks(captured[1]);
    expect(blocks.map((b) => b.type)).toEqual(['tool_result', 'tool_result', 'image', 'image']);
    expect(blocks.filter((b) => b.type === 'image').map((b) => (b as Img).filename)).toEqual([
      'a.png',
      'b.png',
    ]);
  });

  it('a model without image support gets a text placeholder, not the image', async () => {
    const { captured } = await runWith({
      tools: [imageTool('shot', [img('a.png')])],
      calls: [{ id: 't1', name: 'shot' }],
      capabilities: undefined,
    });
    const blocks = lastUserBlocks(captured[1]);
    expect(blocks.map((b) => b.type)).toEqual(['tool_result', 'text']);
    expect(blocks[1]).toEqual({
      type: 'text',
      text: '[screenshot not sent — this model cannot read images]',
    });
  });

  it('an image over 5 MB (decoded) becomes a too-large text line', async () => {
    const big = Buffer.alloc(VISION_IMAGE_MAX_BYTES + 1, 1).toString('base64');
    const { captured } = await runWith({
      tools: [imageTool('shot', [img('big.png', big)])],
      calls: [{ id: 't1', name: 'shot' }],
      capabilities: VISION,
    });
    const blocks = lastUserBlocks(captured[1]);
    expect(blocks.map((b) => b.type)).toEqual(['tool_result', 'text']);
    expect(blocks[1]).toEqual({ type: 'text', text: '[screenshot not sent — too large]' });
  });

  it('persisted rows hold no base64 (D8)', async () => {
    const { session } = await runWith({
      tools: [imageTool('shot', [img('a.png')])],
      calls: [{ id: 't1', name: 'shot' }],
      capabilities: VISION,
    });
    const { id } = (await session.getSessionByKey('cli:img')) ?? { id: '' };
    const rows = await session.getMessages(id);
    expect(JSON.stringify(rows)).not.toContain(B64);
    const toolRow = rows.find((r) => r.role === 'tool_result');
    expect(toolRow?.content).toContain('[screenshot: shot]');
  });

  it('a steer in the same iteration lands after the images', async () => {
    const q: SteerEntry[] = [];
    const sink: SteerSink = {
      push: (text) => {
        q.push({ text });
        return true;
      },
      drain: () => q.splice(0).map((e) => e.text),
      drainEntries: () => q.splice(0),
      depth: () => q.length,
    };
    const { captured } = await runWith({
      tools: [imageTool('shot', [img('a.png')])],
      calls: [{ id: 't1', name: 'shot' }],
      capabilities: VISION,
      steer: sink,
      onFirst: () => sink.push('look left'),
    });
    const blocks = lastUserBlocks(captured[1]);
    expect(blocks.map((b) => b.type)).toEqual(['tool_result', 'image', 'text']);
    expect(blocks[2]).toEqual({ type: 'text', text: '[USER STEER]: look left' });
  });
});
