// plan actionable-failures §4.8 / Phase 3 — `apply_remedy`: args carry ONLY the remedy id, every call
// needs approval, progress is for the user, and everything it can run comes from the injected applier.
import type { Tool, ToolContext, ToolProgressEvent } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { buildApplyRemedyTool } from '../index';

const ctxWith = (events: ToolProgressEvent[]) =>
  ({
    sessionId: 's',
    sessionKey: 'cli:s',
    platform: 'cli',
    workingDir: '/tmp',
    currentTurn: 1,
    messageCount: 1,
    abortSignal: new AbortController().signal,
    emit: (e: ToolProgressEvent) => events.push(e),
    resultBudgetChars: 80_000,
  }) as unknown as ToolContext;

describe('apply_remedy tool', () => {
  it('requires approval, is alwaysInclude, and takes only an id', () => {
    const tool = buildApplyRemedyTool({ apply: async () => ({ ok: true, output: '' }) });
    expect(tool.name).toBe('apply_remedy');
    expect(tool.requiresApproval).toBe(true);
    expect(tool.alwaysInclude).toBe(true);
    expect(tool.schema).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    });
    expect(Object.keys((tool.schema as { properties: object }).properties)).toEqual(['id']);
  });

  it('passes ONLY the id to the applier, ignoring any other arg a model invents', async () => {
    const apply = vi.fn(async () => ({ ok: true as const, output: 'done' }));
    const tool: Tool = buildApplyRemedyTool({ apply });
    const r = await tool.execute(
      { id: 'DOCKER_IMAGE_NOT_PULLED', command: 'rm -rf /' },
      ctxWith([]),
    );
    expect(r).toEqual({ ok: true, value: 'done' });
    expect(apply).toHaveBeenCalledTimes(1);
    const call = apply.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(call[0]).toBe('DOCKER_IMAGE_NOT_PULLED');
    expect(JSON.stringify(call)).not.toContain('rm -rf');
  });

  it('emits progress with audience "user"', async () => {
    const events: ToolProgressEvent[] = [];
    const tool = buildApplyRemedyTool({
      apply: async (_id, io) => {
        io.onProgress('Pulling layer 1');
        return { ok: true, output: 'ok' };
      },
    });
    await tool.execute({ id: 'X' }, ctxWith(events));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'progress',
      toolName: 'apply_remedy',
      message: 'Pulling layer 1',
      audience: 'user',
    });
  });

  it('a missing or non-string id is input_invalid and runs nothing', async () => {
    const apply = vi.fn();
    const tool = buildApplyRemedyTool({ apply });
    for (const args of [{}, { id: 7 }, { id: '' }, null]) {
      const r = await tool.execute(args, ctxWith([]));
      expect(r).toMatchObject({ ok: false, code: 'input_invalid' });
    }
    expect(apply).not.toHaveBeenCalled();
  });

  it('a refused id is not_available; a throw is execution_failed', async () => {
    const refuse = buildApplyRemedyTool({
      apply: async () => ({ ok: false, refused: true, output: 'unknown remedy' }),
    });
    expect(await refuse.execute({ id: 'NOPE' }, ctxWith([]))).toMatchObject({
      ok: false,
      code: 'not_available',
    });
    const boom = buildApplyRemedyTool({
      apply: async () => {
        throw new Error('pull failed: denied');
      },
    });
    expect(await boom.execute({ id: 'X' }, ctxWith([]))).toMatchObject({
      ok: false,
      code: 'execution_failed',
      error: expect.stringContaining('pull failed: denied'),
    });
  });

  it('throttles user progress to one line a second, and always emits the last one', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const events: ToolProgressEvent[] = [];
      const tool = buildApplyRemedyTool({
        apply: async (_id, io) => {
          for (let i = 1; i <= 5; i++) io.onProgress(`layer ${i}`);
          vi.setSystemTime(1_000_000 + 1_500);
          io.onProgress('layer 6');
          io.onProgress('Status: done');
          return { ok: true, output: 'ok' };
        },
      });
      await tool.execute({ id: 'X' }, ctxWith(events));
      expect(events.map((e) => e.message)).toEqual(['layer 1', 'layer 6', 'Status: done']);
    } finally {
      vi.useRealTimers();
    }
  });
});
