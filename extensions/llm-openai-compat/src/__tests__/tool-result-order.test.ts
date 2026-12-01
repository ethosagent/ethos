// plan 08 Task 2.4 — Chat Completions requires the `tool` messages to follow
// the assistant `tool_calls` message directly. A user message that holds
// tool_result blocks plus an image (a tool screenshot, a steer attachment) must
// serialize the tool messages first and the media user message after.

import type { Message } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { toOpenAIMessages } from '../index';

describe('toOpenAIMessages — tool_result before media', () => {
  it('[tool_result x, tool_result y, image] → [tool x, tool y, user(multipart image)]', () => {
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'x', content: 'rx' },
          { type: 'tool_result', tool_use_id: 'y', content: 'ry' },
          { type: 'image', mediaType: 'image/png', data: 'AAAA' },
        ],
      },
    ];
    expect(toOpenAIMessages(messages)).toEqual([
      { role: 'tool', tool_call_id: 'x', content: 'rx' },
      { role: 'tool', tool_call_id: 'y', content: 'ry' },
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
      },
    ]);
  });

  it('text placed after the tool_results also follows the tool messages', () => {
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'x', content: 'rx' },
          { type: 'text', text: '[USER STEER]: left' },
        ],
      },
    ];
    expect(toOpenAIMessages(messages)).toEqual([
      { role: 'tool', tool_call_id: 'x', content: 'rx' },
      { role: 'user', content: '[USER STEER]: left' },
    ]);
  });

  it('keeps original block order in the multipart user content', () => {
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'x', content: 'rx' },
          { type: 'image', mediaType: 'image/png', data: 'RES' },
          { type: 'text', text: '[USER STEER]: look' },
          { type: 'image', mediaType: 'image/png', data: 'STEER' },
        ],
      },
    ];
    expect(toOpenAIMessages(messages)).toEqual([
      { role: 'tool', tool_call_id: 'x', content: 'rx' },
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,RES' } },
          { type: 'text', text: '[USER STEER]: look' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,STEER' } },
        ],
      },
    ]);
  });

  const asst: Message = {
    role: 'assistant',
    content: [
      { type: 'tool_use', id: 't1', name: 'a', input: {} },
      { type: 'tool_use', id: 't2', name: 'b', input: {} },
    ],
  };

  it('a text steer after the assistant tool_calls serializes [assistant, tool, tool, user]', () => {
    const out = toOpenAIMessages([
      asst,
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
          { type: 'tool_result', tool_use_id: 't2', content: 'r2' },
          { type: 'text', text: '[USER STEER]: stop' },
        ],
      },
    ]);
    expect(out.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
    expect(out[1]).toMatchObject({ role: 'tool', tool_call_id: 't1' });
  });

  it('an image steer serializes [assistant, tool, tool, user(multipart image_url)]', () => {
    const out = toOpenAIMessages([
      asst,
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
          { type: 'tool_result', tool_use_id: 't2', content: 'r2' },
          { type: 'image', mediaType: 'image/png', data: 'AAAA' },
        ],
      },
    ]);
    expect(out.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
    const user = out[3] as { content: Array<{ type: string }> };
    expect(user.content.map((c) => c.type)).toEqual(['image_url']);
  });

  it('two tool results and a steer serialize [assistant, tool, tool, user]', () => {
    const out = toOpenAIMessages([
      asst,
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
          { type: 'tool_result', tool_use_id: 't2', content: 'r2' },
          { type: 'text', text: '[USER STEER]: stop' },
        ],
      },
    ]);
    expect(out.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user']);
  });

  it('a user message without tool results is unchanged', () => {
    expect(toOpenAIMessages([{ role: 'user', content: 'hello' }])).toEqual([
      { role: 'user', content: 'hello' },
    ]);
  });
});
