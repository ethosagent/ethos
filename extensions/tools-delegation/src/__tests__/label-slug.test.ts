// A delegated child's label is a segment of its session key (`<key>:sub:<label>:...`,
// `:moa:<label>:...`): a `:` in it would forge a segment (`childContainedCtx` in packages/wiring reads
// `:job:` / `:sub:` out of the key). Enforcer: `labelRefusal` (label.ts), called by delegate_task and
// mixture_of_agents (and the background job spawn) in index.ts.
import type { AgentLoop } from '@ethosagent/core';
import type { ToolContext } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { createDelegateTaskTool, createMixtureOfAgentsTool } from '../index';

const ctx: ToolContext = {
  sessionId: 'parent-session',
  sessionKey: 'cli:test',
  platform: 'cli',
  workingDir: '/tmp',
  agentId: 'depth:0',
  currentTurn: 1,
  messageCount: 1,
  abortSignal: new AbortController().signal,
  emit: () => {},
  resultBudgetChars: 80_000,
};

const neverRuns = () => {
  const run = vi.fn();
  return { run, loop: { run } as unknown as AgentLoop };
};

describe('delegation labels are slugs', () => {
  it.each(['a:job:x', 'x:sub:y', 'Has Space', ''])(
    'delegate_task refuses the label %j and never runs a child',
    async (label) => {
      const { run, loop } = neverRuns();
      const result = await createDelegateTaskTool(loop).execute({ prompt: 'x', label }, ctx);
      expect(result).toMatchObject({ ok: false, code: 'input_invalid' });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('mixture_of_agents refuses a label with a colon and never runs a child', async () => {
    const { run, loop } = neverRuns();
    const result = await createMixtureOfAgentsTool(loop).execute(
      { agents: [{ prompt: 'x', label: 'a:job:x' }] },
      ctx,
    );
    expect(result).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(run).not.toHaveBeenCalled();
  });
});
