// basis-existing-issues T1.2 audit: Converse accepts a text block after the
// toolResult blocks of one user message, and the transport keeps their order.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { staticCredentials } from '../sigv4';
import { streamBedrockConverse } from '../transport';
import { concat, MINIMAL_FRAMES, streamOf } from './eventstream-fixtures';

const CONFIG = {
  region: 'us-east-1',
  modelId: 'us.anthropic.claude-sonnet-4-5',
  sigv4: { region: 'us-east-1', credentials: staticCredentials('AKID', 'secret') },
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('streamBedrockConverse — tool result + steer text', () => {
  it('sends toolResult before the steer text in one user message', async () => {
    const fetchFn = vi.fn(
      async (_url: unknown, _init?: RequestInit) =>
        new Response(streamOf(concat(MINIMAL_FRAMES)), {
          status: 200,
          headers: { 'content-type': 'application/vnd.amazon.eventstream' },
        }),
    );
    vi.stubGlobal('fetch', fetchFn);
    for await (const _chunk of streamBedrockConverse(
      CONFIG,
      [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'a', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
            { type: 'text', text: '[USER STEER]: stop' },
          ],
        },
      ],
      [],
      {},
    )) {
      // drain
    }
    const init = fetchFn.mock.calls[0]?.[1] as RequestInit | undefined;
    const sent = JSON.parse(String(init?.body)) as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(sent.messages.map((m) => m.role)).toEqual(['assistant', 'user']);
    expect(sent.messages[1]?.content.map((b) => Object.keys(b)[0])).toEqual(['toolResult', 'text']);
  });
});
