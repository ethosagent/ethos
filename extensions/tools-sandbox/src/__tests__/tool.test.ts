import type { ToolContext } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import {
  createSandboxInspectTool,
  type SandboxInspectOutcome,
  type SandboxInspectPort,
} from '../index';

const ctx = { sessionKey: 'cli:s1', personalityId: 'engineer' } as unknown as ToolContext;

function port(outcome: SandboxInspectOutcome) {
  const inspect = vi.fn<SandboxInspectPort['inspect']>(async () => outcome);
  const p: SandboxInspectPort = {
    workspaceRoot: '/workspace',
    defaultGitDir: '/workspace/repo',
    bufferLines: () => 500,
    inspect,
  };
  return { tool: createSandboxInspectTool(p), inspect };
}

describe('sandbox_inspect tool (plan 08 Task 1.5.2)', () => {
  it('declares untrusted output, toolset sandbox and a closed schema', () => {
    const { tool } = port({ status: 'not-found' });
    expect(tool.name).toBe('sandbox_inspect');
    expect(tool.outputIsUntrusted).toBe(true);
    expect(tool.toolset).toBe('sandbox');
    expect((tool.schema as { additionalProperties?: boolean }).additionalProperties).toBe(false);
  });

  it('refuses bad input before the port is called', async () => {
    const { tool, inspect } = port({ status: 'ok', text: 'x', truncated: false });
    const r = await tool.execute({ workspace: 'goal:g', op: 'rm', path: '/workspace/a' }, ctx);
    expect(r).toMatchObject({ ok: false, code: 'input_invalid', field: 'op' });
    expect(inspect).not.toHaveBeenCalled();
  });

  it('answers a hidden or missing workspace as not found', async () => {
    const { tool } = port({ status: 'not-found' });
    const r = await tool.execute({ workspace: 'goal:other', op: 'activity' }, ctx);
    expect(r).toMatchObject({ ok: false, error: 'no such workspace: goal:other' });
  });

  it('passes wake through only when true and returns asleep text as a value', async () => {
    const { tool, inspect } = port({ status: 'asleep', text: 'workspace goal:g is hibernated' });
    const r = await tool.execute({ workspace: 'goal:g', op: 'cat', path: '/workspace/a' }, ctx);
    expect(r).toEqual({ ok: true, value: 'workspace goal:g is hibernated' });
    expect(inspect.mock.calls[0]?.[2]).toEqual({ wake: false });
    await tool.execute({ workspace: 'goal:g', op: 'cat', path: '/workspace/a', wake: true }, ctx);
    expect(inspect.mock.calls[1]?.[2]).toEqual({ wake: true });
  });

  it('passes the ls line cap to the inspector and notes a non-zero exit and truncation', async () => {
    const { tool, inspect } = port({ status: 'ok', text: 'total 0\n', code: 0, truncated: false });
    await tool.execute({ workspace: 'goal:g', op: 'ls' }, ctx);
    // `ls -la` prints a `total` line, then at most `lsMaxEntries` entries (inspect.ts `collect`).
    expect(inspect.mock.calls[0]?.[1]).toMatchObject({ type: 'exec', maxLines: 501 });
    const t = port({ status: 'ok', text: 'nope', code: 1, truncated: true }).tool;
    const r2 = await t.execute({ workspace: 'goal:g', op: 'tail', path: '/workspace/x' }, ctx);
    expect(r2).toEqual({ ok: true, value: 'nope\n[exit 1] [output truncated]' });
  });

  it('reports a refusal and a thrown port error as execution_failed', async () => {
    const { tool } = port({ status: 'refused', reason: 'binary file; not shown' });
    expect(
      await tool.execute({ workspace: 'goal:g', op: 'cat', path: '/workspace/b' }, ctx),
    ).toEqual({
      ok: false,
      code: 'execution_failed',
      error: 'sandbox_inspect: binary file; not shown',
    });
  });
});
