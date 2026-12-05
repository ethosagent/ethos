// plan actionable-failures §4.7 / L2.2 / D9 — `diagnose` replaces the dead `run_doctor`: always
// included, reports only the CALLING personality's runtime, read-only (it only calls the injected
// function). The checks themselves live in packages/wiring (runtime-diagnostics.ts).
import type { Tool, ToolContext } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { buildDebugTools, buildDiagnoseTool } from '../index';

const ctx = (personalityId?: string) =>
  ({
    sessionId: 's',
    sessionKey: 'cli:s',
    platform: 'cli',
    workingDir: '/tmp',
    currentTurn: 1,
    messageCount: 1,
    abortSignal: new AbortController().signal,
    emit: () => {},
    resultBudgetChars: 80_000,
    ...(personalityId !== undefined ? { personalityId } : {}),
  }) as unknown as ToolContext;

const DIAGNOSIS = {
  execution: {
    backend: 'docker',
    hostBinariesReachable: false,
    dockerSocketReachable: false,
    mounts: [],
  },
  checks: [{ id: 'docker-daemon', status: 'ok', message: 'reachable' }],
};

describe('diagnose tool', () => {
  it('is alwaysInclude, in the debug toolset, with no args', () => {
    const tool = buildDiagnoseTool({ diagnose: async () => DIAGNOSIS });
    expect(tool.name).toBe('diagnose');
    expect(tool.alwaysInclude).toBe(true);
    expect(tool.toolset).toBe('debug');
    // It relays `docker info` stderr and backend error text, which is not Ethos-authored.
    expect(tool.outputIsUntrusted).toBe(true);
    expect(tool.schema).toMatchObject({ properties: {}, required: [] });
  });

  it('calls deps.diagnose with the calling personality and returns the JSON', async () => {
    const diagnose = vi.fn(async () => DIAGNOSIS);
    const result = await buildDiagnoseTool({ diagnose }).execute({}, ctx('swing-trader'));
    expect(diagnose).toHaveBeenCalledWith('swing-trader');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(result.value)).toEqual(DIAGNOSIS);
  });

  it('ignores a personalityId passed as an argument (only the caller is reported)', async () => {
    const diagnose = vi.fn(async () => DIAGNOSIS);
    await buildDiagnoseTool({ diagnose }).execute({ personalityId: 'other' }, ctx('mine'));
    expect(diagnose).toHaveBeenCalledWith('mine');
  });

  it('a missing ctx.personalityId is input_invalid and never calls diagnose', async () => {
    const diagnose = vi.fn(async () => DIAGNOSIS);
    const result = await buildDiagnoseTool({ diagnose }).execute({}, ctx());
    expect(result).toMatchObject({ ok: false, code: 'input_invalid' });
    expect(diagnose).not.toHaveBeenCalled();
  });

  it('a throwing diagnose is execution_failed', async () => {
    const result = await buildDiagnoseTool({
      diagnose: async () => {
        throw new Error('boom');
      },
    }).execute({}, ctx('p'));
    expect(result).toMatchObject({ ok: false, code: 'execution_failed', error: 'boom' });
  });
});

describe('buildDebugTools', () => {
  it('no longer carries run_doctor, and does not carry diagnose (it is registered outside the debug gate)', () => {
    const names = buildDebugTools({ sessionStore: {} as never }).map((t: Tool) => t.name);
    expect(names).not.toContain('run_doctor');
    expect(names).not.toContain('diagnose');
    expect(names).toContain('get_session_events');
  });
});
