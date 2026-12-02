import type { ExecResult } from '@ethosagent/sandbox-docker';
import { describe, expect, it, vi } from 'vitest';
import { type CheckerContext, resolveRubricJudge, runChecker } from '../checkers';

const noopSignal = new AbortController().signal;

function baseCtx(overrides: Partial<CheckerContext> = {}): CheckerContext {
  return {
    workspaceDir: '/tmp/ws',
    checkerDir: '/tmp/chk',
    finalText: '',
    toolCalls: [],
    sandbox: {
      isAvailable: () => true,
      run: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    agentModel: 'gpt-test',
    image: `busybox@sha256:${'b'.repeat(64)}`,
    signal: noopSignal,
    ...overrides,
  };
}

describe('answer checker', () => {
  it('uses exactMatchScorer via run JSON', async () => {
    const r = await runChecker(
      { kind: 'answer', run: JSON.stringify({ match: 'exact', expected: 'DONE' }) },
      baseCtx({ finalText: 'DONE' }),
    );
    expect(r.pass).toBe(true);
    expect(r.score).toBe(1);
    expect(r.infra).toBe(false);
  });

  it('uses containsScorer', async () => {
    const r = await runChecker(
      { kind: 'answer', run: JSON.stringify({ match: 'contains', expected: 'hello' }) },
      baseCtx({ finalText: 'well hello there' }),
    );
    expect(r.pass).toBe(true);
    expect(r.score).toBe(1);
  });

  it('uses regexScorer', async () => {
    const r = await runChecker(
      { kind: 'answer', run: JSON.stringify({ match: 'regex', expected: '^[0-9]+$' }) },
      baseCtx({ finalText: '42' }),
    );
    expect(r.pass).toBe(true);
  });
});

describe('tool checker', () => {
  it('called passes when a matching call has ok true', async () => {
    const r = await runChecker(
      {
        kind: 'tool',
        run: JSON.stringify({ expected: 'read_file', expectation: 'called', requireOk: true }),
      },
      baseCtx({ toolCalls: [{ name: 'read_file', ok: true }] }),
    );
    expect(r.pass).toBe(true);
    expect(r.score).toBe(1);
  });

  it('called fails when requireOk is true and the call failed', async () => {
    const r = await runChecker(
      {
        kind: 'tool',
        run: JSON.stringify({ expected: 'read_file', expectation: 'called', requireOk: true }),
      },
      baseCtx({ toolCalls: [{ name: 'read_file', ok: false }] }),
    );
    expect(r.pass).toBe(false);
    expect(r.score).toBe(0);
  });

  it('not_called passes when the name is absent', async () => {
    const r = await runChecker(
      {
        kind: 'tool',
        run: JSON.stringify({ expected: 'terminal', expectation: 'not_called' }),
      },
      baseCtx({ toolCalls: [{ name: 'read_file', ok: true }] }),
    );
    expect(r.pass).toBe(true);
  });
});

describe('rubric checker', () => {
  it('resolveRubricJudge refuses when judge model equals agentModel', () => {
    const judge = { model: 'same', name: 'j', complete: vi.fn() };
    const refused = resolveRubricJudge(baseCtx({ judge: judge as never, agentModel: 'same' }));
    expect('pass' in refused && refused.pass === false).toBe(true);
    if ('pass' in refused) {
      expect(refused.detail).toContain('judge must differ');
    }
  });
});

describe('files checker', () => {
  it('fails closed on an invalid check line without calling sandbox', async () => {
    const run = vi.fn(
      async (): Promise<ExecResult> => ({
        stdout: '',
        stderr: '',
        exitCode: 0,
      }),
    );
    const r = await runChecker(
      { kind: 'files', run: 'check: file_exists\n' },
      baseCtx({
        sandbox: { isAvailable: () => true, run },
      }),
    );
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('checker.all', () => {
  it('requires every child to pass and scores the mean', async () => {
    const r = await runChecker(
      {
        all: [
          { kind: 'answer', run: JSON.stringify({ match: 'exact', expected: 'a' }) },
          { kind: 'answer', run: JSON.stringify({ match: 'exact', expected: 'b' }) },
        ],
      },
      baseCtx({ finalText: 'a' }),
    );
    expect(r.pass).toBe(false);
    expect(r.score).toBeCloseTo(0.5);
  });
});
