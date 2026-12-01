// basis-existing-issues T1.2 audit: a user message holding a tool_result plus a
// steer text is valid for the Responses API: `function_call_output` directly
// follows the `function_call`, the steer is a later user item.
import type { Message } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { toResponsesInput } from '../responses-adapter';

describe('toResponsesInput — tool result + steer text', () => {
  it('emits function_call, function_call_output, then the steer as a user item', () => {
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
    expect(toResponsesInput(messages)).toEqual([
      { type: 'function_call', call_id: 't1', name: 'a', arguments: '{}' },
      { type: 'function_call_output', call_id: 't1', output: 'r1' },
      { role: 'user', content: '[USER STEER]: stop' },
    ]);
  });
});
