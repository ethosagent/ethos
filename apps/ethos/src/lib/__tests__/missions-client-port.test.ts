import type { Storage } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { bindMissionsClientPort } from '../missions-client-port';

// Review fix 5.5 S5/B1: the MCP and ACP port built for `ethos mcp serve`, `ethos acp` and
// `ethos serve`/`boot` can read but never approve. Enforcer: createMissionsClientPort's `answer`.

function bound() {
  const answerQuestion = vi.fn(async () => ({ ok: true as const, kind: 'answered' as const }));
  const port = bindMissionsClientPort({
    // biome-ignore lint/suspicious/noExplicitAny: a stub of the runtime methods the answer path touches
    missions: { answerQuestion } as any,
    personalities: { get: () => undefined },
    storage: {} as Storage,
    dataDir: '/nonexistent',
  });
  return { port, answerQuestion };
}

describe('bindMissionsClientPort', () => {
  it('refuses an option number and never reaches the runtime', async () => {
    const { port, answerQuestion } = bound();
    expect(await port.answer('q1', 0)).toMatchObject({ ok: false, code: 'owner_surface_required' });
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it('lets skip reach the runtime as the cli actor', async () => {
    const { port, answerQuestion } = bound();
    expect(await port.answer('q1', 'skip')).toMatchObject({ ok: true });
    expect(answerQuestion).toHaveBeenCalledWith({
      questionId: 'q1',
      option: 'skip',
      actor: 'cli',
    });
  });
});
