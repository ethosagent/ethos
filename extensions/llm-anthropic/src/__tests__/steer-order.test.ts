// basis-existing-issues T1.2 audit: Anthropic accepts text blocks after the
// tool_result blocks of one user message, and toAnthropicMessages keeps order.
import type { Message } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { toAnthropicMessages } from '../index';

describe('toAnthropicMessages — tool result + steer text', () => {
  it('keeps tool_result blocks first and the steer text after, in one user message', () => {
    const messages: Message[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'a', input: {} }] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
          { type: 'text', text: '[USER STEER]: stop' },
        ],
      },
    ];
    const out = toAnthropicMessages(messages);
    expect(out.map((m) => m.role)).toEqual(['assistant', 'user']);
    const blocks = out[1]?.content as Array<{ type: string }>;
    expect(blocks.map((b) => b.type)).toEqual(['tool_result', 'text']);
  });
});
