// Task 4.7c: the wake drain's turn port is a plain loop turn that names its audience and the mission.
import type { AgentEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionWakeTurn } from '../mission-wake-turn';

describe('createMissionWakeTurn', () => {
  it('runs the loop with the wake text, the mission session, private audience and the system initiator', async () => {
    const calls: Array<{ text: string; opts: Record<string, unknown> }> = [];
    const signal = new AbortController().signal;
    const port = createMissionWakeTurn({
      loop: {
        run: (text, opts) => {
          calls.push({ text, opts: { ...opts } });
          return (async function* (): AsyncGenerator<AgentEvent> {
            yield { type: 'done', text: 'ok', turnCount: 1 };
          })();
        },
      },
    });
    const seen: string[] = [];
    for await (const e of port.runTurn({
      personalityId: 'engineer',
      sessionKey: 'mission:m1:wake:w1',
      text: 'woken',
      roomAudience: 'private',
      abortSignal: signal,
    })) {
      seen.push(e.type);
    }
    expect(seen).toEqual(['done']);
    expect(calls).toEqual([
      {
        text: 'woken',
        opts: {
          sessionKey: 'mission:m1:wake:w1',
          roomAudience: 'private',
          initiator: 'system',
          personalityId: 'engineer',
          abortSignal: signal,
          skipMemoryPrefetch: true,
          skipProjectContext: true,
        },
      },
    ]);
  });
});
