// plan 08 Task 7.1 — the native `computer_toolset_20260801` adapter, asserted on the exact wire
// bytes through the SDK's fetch seam (no network).
//
// - Supported model + desktop tools present: the request carries the toolset entry (unsupported and
//   absent members disabled through `configs`) and omits the generic desktop schemas.
// - An inbound member `tool_use` becomes tool_use_* chunks for the generic tool with mapped args.
// - History replay re-serializes the generic call as the member, and the following tool_result gets
//   `toolset_name` and the screenshot folded into its content as [text, image].
// - An unsupported model keeps the generic schemas and the generic replay.

import type { CompletionChunk, Message, ToolDefinitionLite } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  COMPUTER_TOOLSET_MODELS,
  type NativeToolsetConfig,
  supportsComputerToolset,
} from '../computer-toolset';
import { AnthropicProvider } from '../index';

// A stand-in for DESKTOP_NATIVE_MAP (extensions/tools-desktop/src/native-map.ts): the two
// extensions never import each other, so the test hands the provider its own data.
const MAP: NativeToolsetConfig['map'] = {
  double_click: {
    tool: 'desktop_click',
    mapArgs: (i) => ({ x: coordOf(i)[0], y: coordOf(i)[1], clicks: 2, effect: 'unknown' }),
    matches: (a) => a.clicks === 2,
    unmapArgs: (a) => ({ coordinate: [a.x, a.y] }),
  },
  left_click: {
    tool: 'desktop_click',
    mapArgs: (i) => ({ x: coordOf(i)[0], y: coordOf(i)[1], effect: 'unknown' }),
    unmapArgs: (a) => ({ coordinate: [a.x, a.y] }),
  },
  screenshot: { tool: 'desktop_screenshot', mapArgs: () => ({}), unmapArgs: () => ({}) },
};

function coordOf(i: Record<string, unknown>): unknown[] {
  return Array.isArray(i.coordinate) ? i.coordinate : [];
}

const NATIVE: NativeToolsetConfig = {
  toolset: 'desktop',
  type: 'computer_toolset_20260801',
  map: MAP,
  disabled: ['hold_key'],
};

const def = (name: string): ToolDefinitionLite => ({
  name,
  description: `${name} tool`,
  parameters: { type: 'object', properties: {} },
});
const TOOLS = [
  def('desktop_click'),
  def('desktop_screenshot'),
  def('desktop_request_takeover'),
  def('read_file'),
];

function sse(events: Array<Record<string, unknown>>): string {
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n`).join('\n')}\n`;
}

function memberStream(model: string, toolBlock: Record<string, unknown>, json: string[]): string {
  return sse([
    {
      type: 'message_start',
      message: {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', input: {}, ...toolBlock },
    },
    ...json.map((partial_json) => ({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json },
    })),
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]);
}

async function run(
  model: string,
  messages: Message[],
  body: string,
  config: { native?: NativeToolsetConfig[] } = { native: [NATIVE] },
): Promise<{ chunks: CompletionChunk[]; sent: Record<string, unknown> }> {
  let sent: Record<string, unknown> = {};
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('count_tokens')) {
      return new Response(JSON.stringify({ input_tokens: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    sent = JSON.parse(String(init?.body ?? '{}'));
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const provider = new AnthropicProvider({
    apiKey: 'k',
    model,
    maxRetries: 0,
    fetchImpl,
    ...(config.native ? { nativeToolsets: config.native } : {}),
  });
  const chunks: CompletionChunk[] = [];
  for await (const c of provider.complete(messages, TOOLS, {})) chunks.push(c);
  return { chunks, sent };
}

const textStream = (model: string) =>
  sse([
    {
      type: 'message_start',
      message: {
        id: 'm',
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: 'message_stop' },
  ]);

const hello: Message[] = [{ role: 'user', content: 'go' }];
const toolNames = (sent: Record<string, unknown>): string[] =>
  (Array.isArray(sent.tools) ? sent.tools : []).map((t) => t.name ?? t.type);

describe('supportsComputerToolset', () => {
  it('accepts the five documented models in any id form and nothing else', () => {
    for (const m of COMPUTER_TOOLSET_MODELS) expect(supportsComputerToolset(m)).toBe(true);
    expect(supportsComputerToolset('claude-sonnet-5-5-20261001')).toBe(true);
    expect(supportsComputerToolset('us.anthropic.claude-opus-5-5-v1:0')).toBe(true);
    expect(supportsComputerToolset('claude-sonnet-4-6')).toBe(false);
    expect(supportsComputerToolset('claude-opus-4-8')).toBe(false);
    expect(supportsComputerToolset('gpt-5')).toBe(false);
  });
});

describe('request', () => {
  it('sends the toolset entry and omits the generic desktop schemas it replaces', async () => {
    const { sent } = await run('claude-sonnet-5-5', hello, textStream('claude-sonnet-5-5'));
    const tools = sent.tools as Array<Record<string, unknown>>;
    expect(toolNames(sent).sort()).toEqual([
      'computer_toolset_20260801',
      'desktop_request_takeover',
      'read_file',
    ]);
    const entry = tools.find((t) => t.type === 'computer_toolset_20260801');
    // Members listed as disabled are off; a member whose tool is offered stays on.
    expect(entry).toEqual({
      type: 'computer_toolset_20260801',
      configs: { hold_key: { enabled: false } },
    });
    expect(entry).not.toHaveProperty('display_width_px');
    expect(sent).not.toHaveProperty('betas');
  });

  it('disables members whose generic tool is not offered to this turn', async () => {
    let sent: Record<string, unknown> = {};
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('count_tokens')) return new Response('{"input_tokens":1}', { status: 200 });
      sent = JSON.parse(String(init?.body ?? '{}'));
      return new Response(textStream('claude-opus-5-5'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    const provider = new AnthropicProvider({
      apiKey: 'k',
      model: 'claude-opus-5-5',
      maxRetries: 0,
      fetchImpl,
      nativeToolsets: [NATIVE],
    });
    for await (const _ of provider.complete(hello, [def('desktop_click')], {})) {
      // drain
    }
    const entry = (sent.tools as Array<Record<string, unknown>>).find(
      (t) => t.type === 'computer_toolset_20260801',
    );
    expect(entry).toEqual({
      type: 'computer_toolset_20260801',
      configs: { screenshot: { enabled: false }, hold_key: { enabled: false } },
    });
  });

  it('keeps the generic schemas on a model outside the supported list', async () => {
    const { sent } = await run('claude-sonnet-4-6', hello, textStream('claude-sonnet-4-6'));
    expect(toolNames(sent).sort()).toEqual([
      'desktop_click',
      'desktop_request_takeover',
      'desktop_screenshot',
      'read_file',
    ]);
  });

  it('keeps the generic schemas when no desktop tool is offered', async () => {
    let sent: Record<string, unknown> = {};
    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('count_tokens')) return new Response('{"input_tokens":1}', { status: 200 });
      sent = JSON.parse(String(init?.body ?? '{}'));
      return new Response(textStream('claude-opus-5-5'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };
    const provider = new AnthropicProvider({
      apiKey: 'k',
      model: 'claude-opus-5-5',
      maxRetries: 0,
      fetchImpl,
      nativeToolsets: [NATIVE],
    });
    for await (const _ of provider.complete(hello, [def('read_file')], {})) {
      // drain
    }
    expect(toolNames(sent)).toEqual(['read_file']);
  });

  it('sends nothing native when the provider has no nativeToolsets', async () => {
    const { sent } = await run('claude-sonnet-5-5', hello, textStream('claude-sonnet-5-5'), {});
    expect(toolNames(sent)).toContain('desktop_click');
    expect(toolNames(sent)).not.toContain('computer_toolset_20260801');
  });
});

describe('inbound member tool_use', () => {
  it('maps left_click to tool_use chunks for desktop_click with mapped args', async () => {
    const body = memberStream(
      'claude-sonnet-5-5',
      { id: 'toolu_1', name: 'left_click', toolset_name: 'computer' },
      ['{"coordi', 'nate": [500, 300]}'],
    );
    const { chunks } = await run('claude-sonnet-5-5', hello, body);
    const calls = chunks.filter((c) => c.type.startsWith('tool_use'));
    expect(calls[0]).toEqual({
      type: 'tool_use_start',
      toolCallId: 'toolu_1',
      toolName: 'desktop_click',
    });
    const json = calls
      .filter((c) => c.type === 'tool_use_delta')
      .map((c) => (c.type === 'tool_use_delta' ? c.partialJson : ''))
      .join('');
    expect(JSON.parse(json)).toEqual({ x: 500, y: 300, effect: 'unknown' });
    expect(calls[calls.length - 1]).toMatchObject({ type: 'tool_use_end', toolCallId: 'toolu_1' });
    expect(chunks.at(-1)).toEqual({ type: 'done', finishReason: 'tool_use' });
  });

  it('treats an empty input as {} (screenshot)', async () => {
    const body = memberStream(
      'claude-sonnet-5-5',
      { id: 'toolu_2', name: 'screenshot', toolset_name: 'computer' },
      [],
    );
    const { chunks } = await run('claude-sonnet-5-5', hello, body);
    const json = chunks.map((c) => (c.type === 'tool_use_delta' ? c.partialJson : '')).join('');
    expect(chunks.find((c) => c.type === 'tool_use_start')).toMatchObject({
      toolName: 'desktop_screenshot',
    });
    expect(JSON.parse(json || '{}')).toEqual({});
  });

  it('passes a plain tool_use (no toolset_name) through untouched', async () => {
    const body = memberStream('claude-sonnet-5-5', { id: 'toolu_3', name: 'read_file' }, [
      '{"path":"a"}',
    ]);
    const { chunks } = await run('claude-sonnet-5-5', hello, body);
    expect(chunks.find((c) => c.type === 'tool_use_start')).toMatchObject({
      toolName: 'read_file',
    });
    expect(chunks.find((c) => c.type === 'tool_use_delta')).toMatchObject({
      partialJson: '{"path":"a"}',
    });
  });

  it('surfaces a member with no map entry under a computer.<member> name instead of dropping it', async () => {
    const body = memberStream(
      'claude-sonnet-5-5',
      { id: 'toolu_4', name: 'cursor_position', toolset_name: 'computer' },
      [],
    );
    const { chunks } = await run('claude-sonnet-5-5', hello, body);
    expect(chunks.find((c) => c.type === 'tool_use_start')).toMatchObject({
      toolName: 'computer.cursor_position',
    });
  });
});

describe('history replay', () => {
  const history: Message[] = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'clicking' },
        {
          type: 'tool_use',
          id: 'toolu_a',
          name: 'desktop_click',
          input: { x: 5, y: 6, effect: 'unknown' },
        },
        {
          type: 'tool_use',
          id: 'toolu_b',
          name: 'desktop_click',
          input: { x: 7, y: 8, clicks: 2, effect: 'edit' },
        },
        { type: 'tool_use', id: 'toolu_c', name: 'read_file', input: { path: 'a' } },
        { type: 'tool_use', id: 'toolu_d', name: 'computer.cursor_position', input: {} },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_a',
          content: 'done\n[screenshot: desktop step 3]',
        },
        {
          type: 'tool_result',
          tool_use_id: 'toolu_b',
          content: 'done\n[screenshot: desktop step 4]',
        },
        { type: 'tool_result', tool_use_id: 'toolu_c', content: 'file text' },
        { type: 'tool_result', tool_use_id: 'toolu_d', content: 'X=1, Y=2' },
        { type: 'image', mediaType: 'image/png', data: 'AAA3', filename: 'desktop-1-3.png' },
        { type: 'image', mediaType: 'image/png', data: 'AAA4', filename: 'desktop-1-4.png' },
        { type: 'image', mediaType: 'image/png', data: 'ZZZZ', filename: 'attachment.png' },
      ],
    },
  ];

  it('re-serializes mapped calls as members and folds each screenshot into its tool_result', async () => {
    const { sent } = await run('claude-sonnet-5-5', history, textStream('claude-sonnet-5-5'));
    const messages = sent.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const assistant = messages[1]?.content ?? [];
    expect(assistant[1]).toEqual({
      type: 'tool_use',
      id: 'toolu_a',
      name: 'left_click',
      toolset_name: 'computer',
      input: { coordinate: [5, 6] },
    });
    expect(assistant[2]).toMatchObject({ name: 'double_click', toolset_name: 'computer' });
    expect(assistant[3]).toMatchObject({ name: 'read_file' });
    expect(assistant[3]).not.toHaveProperty('toolset_name');
    expect(assistant[4]).toMatchObject({ name: 'cursor_position', toolset_name: 'computer' });

    const user = messages[2]?.content ?? [];
    expect(user[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'toolu_a',
      toolset_name: 'computer',
      content: [
        { type: 'text', text: 'done\n[screenshot: desktop step 3]' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA3' } },
      ],
    });
    expect(user[1]).toMatchObject({ toolset_name: 'computer' });
    expect(user[1]?.content).toMatchObject([{ type: 'text' }, { type: 'image' }]);
    expect(user[2]).toEqual({ type: 'tool_result', tool_use_id: 'toolu_c', content: 'file text' });
    // A native result with no screenshot of its own stays text-only, and an image that matches no
    // native result keeps its place after the tool_results.
    expect(user[3]).toMatchObject({
      toolset_name: 'computer',
      content: [{ type: 'text', text: 'X=1, Y=2' }],
    });
    expect(user).toHaveLength(5);
    expect(user[4]).toMatchObject({ type: 'image', source: { data: 'ZZZZ' } });
  });

  it('replays the same history generically on an unsupported model', async () => {
    const { sent } = await run('claude-sonnet-4-6', history, textStream('claude-sonnet-4-6'));
    const messages = sent.messages as Array<{ content: Array<Record<string, unknown>> }>;
    expect(messages[1]?.content[1]).toMatchObject({ name: 'desktop_click' });
    expect(messages[1]?.content[1]).not.toHaveProperty('toolset_name');
    expect(messages[2]?.content[0]).toMatchObject({
      type: 'tool_result',
      content: 'done\n[screenshot: desktop step 3]',
    });
    expect(messages[2]?.content).toHaveLength(7);
  });
});
