// plan 08 D9 — in-run aging of tool-result images with hysteresis, so the
// prompt cache breaks about once per (ceiling - keep) steps, not every step.

import type { Message, MessageContent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { resultImageContent } from '../agent-loop/result-images';
import { ageRunImages } from '../agent-loop/vision-aging';

const WINDOW = { keep: 3, ceiling: 6 };

function resultMsg(n: number): Message {
  return {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: `t${n}`, content: `r${n}` },
      ...resultImageContent(
        [{ mediaType: 'image/png', data: 'AAAA', filename: `desktop-1-${n}.png` }],
        true,
      ),
    ],
  };
}

function history(count: number): Message[] {
  const out: Message[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'go' },
        { type: 'image', mediaType: 'image/png', data: 'AAAA', filename: 'attached.png' },
      ],
    },
  ];
  for (let i = 1; i <= count; i++) {
    out.push({ role: 'assistant', content: `step ${i}` });
    out.push(resultMsg(i));
  }
  return out;
}

function blocks(m: Message | undefined): MessageContent[] {
  return Array.isArray(m?.content) ? m.content : [];
}

describe('ageRunImages (D9 hysteresis)', () => {
  it('returns the same array at or below the ceiling', () => {
    for (const n of [1, 3, 6]) {
      const h = history(n);
      expect(ageRunImages(h, WINDOW)).toBe(h);
    }
  });

  it('the 7th image ages the four oldest in one pass, keeping the newest three', () => {
    const h = history(7);
    const out = ageRunImages(h, WINDOW);
    expect(out).not.toBe(h);
    const imageFiles: string[] = [];
    const aged: string[] = [];
    for (const m of out) {
      for (const b of blocks(m)) {
        if (b.type === 'image' && b.filename?.startsWith('desktop')) imageFiles.push(b.filename);
        if (b.type === 'text' && b.text.startsWith('[image aged out')) aged.push(b.text);
      }
    }
    expect(imageFiles).toEqual(['desktop-1-5.png', 'desktop-1-6.png', 'desktop-1-7.png']);
    expect(aged).toEqual([
      '[image aged out: desktop-1-1.png]',
      '[image aged out: desktop-1-2.png]',
      '[image aged out: desktop-1-3.png]',
      '[image aged out: desktop-1-4.png]',
    ]);
    // tool_result stays first in each message.
    expect(blocks(out[2])[0]?.type).toBe('tool_result');
  });

  it('leaves attachment images in the first user message untouched', () => {
    const out = ageRunImages(history(9), WINDOW);
    expect(blocks(out[0])[1]).toMatchObject({ type: 'image', filename: 'attached.png' });
  });

  it('neither counts nor ages steer images appended to the same message (D9)', () => {
    const steer = (n: number): MessageContent[] => [
      { type: 'image', mediaType: 'image/png', data: 'AAAA', filename: `steer-${n}.png` },
      { type: 'text', text: `[USER STEER]: look ${n}` },
    ];
    const h = history(7);
    for (const i of [1, 2, 3]) {
      const m = h[i * 2];
      if (m && Array.isArray(m.content)) m.content.push(...steer(i));
    }
    // 7 result images + 3 steer images = 10 images, but only 7 are result images.
    const out = ageRunImages(h, WINDOW);
    const steerImages = out
      .flatMap(blocks)
      .filter((b) => b.type === 'image' && b.filename?.startsWith('steer-'));
    expect(steerImages).toHaveLength(3);
    // Exactly the four oldest result images age, not five or more.
    const aged = out
      .flatMap(blocks)
      .filter((b) => b.type === 'text' && b.text.startsWith('[image aged out'));
    expect(aged).toHaveLength(4);
    // At the ceiling of result images, steer images must not trip aging.
    const six = history(6);
    const m = six[2];
    if (m && Array.isArray(m.content)) m.content.push(...steer(1), ...steer(2));
    expect(ageRunImages(six, WINDOW)).toBe(six);
  });

  it('does not mutate its input', () => {
    const h = history(7);
    const snapshot = JSON.stringify(h);
    ageRunImages(h, WINDOW);
    expect(JSON.stringify(h)).toBe(snapshot);
  });

  it('after aging, the next step stays under the ceiling and returns the same array', () => {
    const aged = ageRunImages(history(7), WINDOW);
    aged.push({ role: 'assistant', content: 'step 8' }, resultMsg(8));
    expect(ageRunImages(aged, WINDOW)).toBe(aged);
  });
});

describe('AgentLoop applies RunOptions.runImageWindow before each LLM call', () => {
  const runAging = async (where: 'run-options' | 'loop-config') => {
    const window = { keep: 1, ceiling: 1 };
    const { AgentLoop } = await import('../agent-loop');
    const { InMemorySessionStore } = await import('../defaults/in-memory-session');
    const { DefaultToolRegistry } = await import('../tool-registry');
    const { createTestSafety } = await import('./helpers/test-safety');
    let n = 0;
    const captured: Message[][] = [];
    const registry = new DefaultToolRegistry();
    registry.register({
      name: 'shot',
      description: 'shot',
      schema: { type: 'object' },
      capabilities: {},
      async execute() {
        n++;
        return {
          ok: true as const,
          value: `s${n}`,
          images: [{ mediaType: 'image/png' as const, data: 'AAAA', filename: `d-${n}.png` }],
        };
      },
    });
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
          if (call <= 2) {
            yield { type: 'tool_use_start', toolCallId: `t${call}`, toolName: 'shot' };
            yield { type: 'tool_use_end', toolCallId: `t${call}`, inputJson: '{}' };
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
      ...(where === 'loop-config' ? { options: { runImageWindow: window } } : {}),
    });
    for await (const _ of loop.run('go', {
      sessionKey: 'cli:aging',
      ...(where === 'run-options' ? { runImageWindow: window } : {}),
    })) {
      // drain
    }
    const third = JSON.stringify(captured[2]);
    expect(third).toContain('[image aged out: d-1.png]');
    expect(third).toContain('"filename":"d-2.png"');
    expect(JSON.stringify(captured[1])).toContain('"filename":"d-1.png"');
  };

  it('ages the oldest tool-result screenshot once the ceiling is passed', () =>
    runAging('run-options'));

  it('takes the window from the loop config when RunOptions names none (wiring: desktop.context.*)', () =>
    runAging('loop-config'));
});
