// basis-existing-issues T1.2 audit: Gemini takes functionResponse parts and a
// text part in one user turn, so a steer after a tool result keeps its order.
import type { Message } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { buildGeminiBody } from '../transport';

describe('buildGeminiBody — tool result + steer text', () => {
  it('keeps functionResponse before the steer text in one user turn', () => {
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
    const body = buildGeminiBody(messages, [], {}) as {
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    expect(body.contents.map((c) => c.role)).toEqual(['model', 'user']);
    expect(body.contents[1]?.parts).toEqual([
      { functionResponse: { name: 'a', response: { result: 'r1' } } },
      { text: '[USER STEER]: stop' },
    ]);
  });
});
