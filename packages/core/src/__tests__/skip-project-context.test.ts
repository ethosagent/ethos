// `RunOptions.skipProjectContext` — the enforcer for "this turn loads no project context from the
// host's working directory".
//
// A mission turn is not about the repo the process happened to start in (a mission's repo is a
// sandbox box, reached through its own tools), so the file-context injector (`id: 'file-context'`)
// must not render AGENTS.md / CLAUDE.md from the host cwd into its prompt. The flag is checked at
// the one place injectors run, Step 6 of `agent-loop/stages/context-assembly`. Only the
// file-context injector is skipped; every other injector still fires.

import type {
  CompletionChunk,
  CompletionOptions,
  ContextInjector,
  LLMProvider,
  Message,
} from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, RunOptions } from '../agent-loop';
import { AgentLoop } from '../agent-loop';
import { DefaultPersonalityRegistry } from '../defaults/noop-personality';
import { createTestSafety } from './helpers/test-safety';

async function collect(gen: AsyncGenerator<AgentEvent>): Promise<void> {
  for await (const _e of gen) {
    // drain
  }
}

const llm: LLMProvider = {
  name: 'capture',
  model: 'mock-model',
  maxContextTokens: 200_000,
  supportsCaching: false,
  supportsThinking: false,
  async *complete(
    _m: Message[],
    _t: unknown,
    _o: CompletionOptions,
  ): AsyncIterable<CompletionChunk> {
    yield { type: 'text_delta', text: 'ok' };
    yield { type: 'done', finishReason: 'end_turn' };
  },
  async countTokens() {
    return 1;
  },
};

async function runDrained(opts: RunOptions): Promise<{ fileContext: number; other: number }> {
  const seen = { fileContext: 0, other: 0 };
  const injector = (id: string, bump: () => void): ContextInjector => ({
    id,
    priority: 50,
    async inject() {
      bump();
      return null;
    },
  });
  const personalities = new DefaultPersonalityRegistry();
  vi.spyOn(personalities, 'getDefault').mockReturnValue({ id: 'lean', name: 'Lean', toolset: [] });
  const loop = new AgentLoop({
    llm,
    personalities,
    safety: createTestSafety(),
    injectors: [
      injector('file-context', () => seen.fileContext++),
      injector('other', () => seen.other++),
    ],
  });
  await collect(loop.run('hi', opts));
  return seen;
}

describe('RunOptions.skipProjectContext', () => {
  it('never calls the file-context injector, and still calls the others', async () => {
    const seen = await runDrained({ skipProjectContext: true });
    expect(seen.fileContext).toBe(0);
    expect(seen.other).toBe(1);
  });

  it('is off by default: the file-context injector runs', async () => {
    const seen = await runDrained({});
    expect(seen.fileContext).toBe(1);
    expect(seen.other).toBe(1);
  });
});
