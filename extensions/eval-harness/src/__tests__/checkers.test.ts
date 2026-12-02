import type { ExecResult } from '@ethosagent/sandbox-docker';
import type { LLMProvider } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { type CheckerContext, resolveRubricJudge, runChecker } from '../checkers';
import { probeArgv } from '../checkers/files';
import {
  classifySandboxOutcome,
  isCheckerCommandTimeout,
  isDaemonInfraFailure,
} from '../checkers/sandbox-run';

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

function stubSandbox(
  run: (image: string, cmd: string[]) => Promise<ExecResult>,
  isAvailable = () => true,
) {
  return { isAvailable, run };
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
    expect(r.graderCostUsd).toBe(0);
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

  it('records graderCostUsd from judge usage chunks', async () => {
    async function* complete() {
      yield { type: 'text_delta' as const, text: '1' };
      yield {
        type: 'usage' as const,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          estimatedCostUsd: 0.042,
        },
      };
    }
    const judge: LLMProvider = {
      name: 'stub',
      model: 'judge-other',
      maxContextTokens: 1,
      supportsCaching: false,
      supportsThinking: false,
      complete,
    };
    const r = await runChecker(
      { kind: 'rubric', run: 'mentions the fix' },
      baseCtx({ judge, agentModel: 'agent', finalText: 'the fix' }),
    );
    expect(r.graderCostUsd).toBe(0.042);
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
        sandbox: stubSandbox(run),
      }),
    );
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  const verbCases: Array<{ line: string; verb: string }> = [
    { line: 'check: file_exists hello.txt', verb: 'file_exists' },
    { line: 'check: file_min_bytes hello.txt 10', verb: 'file_min_bytes' },
    { line: 'check: file_contains hello.txt hi', verb: 'file_contains' },
    { line: "check: run bash -c 'echo hi' exit 0", verb: 'run' },
  ];

  for (const { line, verb } of verbCases) {
    it(`files ${verb} invokes the sandbox with a probe command`, async () => {
      const run = vi.fn(async (): Promise<ExecResult> => ({ stdout: '', stderr: '', exitCode: 0 }));
      await runChecker({ kind: 'files', run: line }, baseCtx({ sandbox: stubSandbox(run) }));
      expect(run).toHaveBeenCalledOnce();
      const cmd = run.mock.calls[0]?.[1] ?? [];
      expect(cmd[0]).toBe('sh');
      expect(cmd[1]).toBe('-c');
      if (verb === 'run') {
        expect(cmd[2]).toContain("eval 'bash -c '\\''echo hi'\\'''");
      }
    });
  }
});

describe('state checker', () => {
  it('json compares cat output to expected without shell interpolation', async () => {
    const run = vi.fn(async (_image: string, cmd: string[]): Promise<ExecResult> => {
      expect(cmd).toEqual(['cat', '/workspace/my file.json']);
      return { stdout: '{"ok":true}', stderr: '', exitCode: 0 };
    });
    const r = await runChecker(
      { kind: 'state', run: 'json:my file.json\n{"ok":true}' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(true);
  });

  it('json keeps semicolons in the path as argv, not shell', async () => {
    const run = vi.fn(async (_image: string, cmd: string[]): Promise<ExecResult> => {
      expect(cmd).toEqual(['cat', '/workspace/ok.json;']);
      return { stdout: 'payload', stderr: '', exitCode: 0 };
    });
    const r = await runChecker(
      { kind: 'state', run: 'json:ok.json;\npayload' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('sqlite requires expected output and compares stdout', async () => {
    const run = vi.fn(async (_image: string, cmd: string[]): Promise<ExecResult> => {
      expect(cmd).toEqual(['sqlite3', '/workspace/state.sqlite', 'SELECT 1']);
      return { stdout: '1\n', stderr: '', exitCode: 0 };
    });
    const r = await runChecker(
      { kind: 'state', run: 'sqlite:\nSELECT 1\n1' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(true);
  });

  it('sqlite fails when expected output is missing', async () => {
    const run = vi.fn(async (): Promise<ExecResult> => ({ stdout: '1', stderr: '', exitCode: 0 }));
    const r = await runChecker(
      { kind: 'state', run: 'sqlite:\nSELECT 1' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('sqlite fails when output does not match expected', async () => {
    const run = vi.fn(
      async (): Promise<ExecResult> => ({
        stdout: '2',
        stderr: '',
        exitCode: 0,
      }),
    );
    const r = await runChecker(
      { kind: 'state', run: 'sqlite:\nSELECT 1\n1' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(false);
  });
});

describe('sandbox infra classification', () => {
  it('distinguishes checker command timeout from daemon connection timed out', () => {
    expect(isCheckerCommandTimeout('Docker command timed out after 1000ms')).toBe(true);
    expect(
      classifySandboxOutcome('', 'Cannot connect to the Docker daemon: connection timed out'),
    ).toEqual({ timedOut: false, infra: true });
    expect(classifySandboxOutcome('', 'Docker command timed out after 5ms')).toEqual({
      timedOut: true,
      infra: false,
    });
  });

  it('marks pull and daemon errors as infra', () => {
    expect(isDaemonInfraFailure('Error response from daemon: pull access denied')).toBe(true);
    expect(isDaemonInfraFailure('failed to pull image xyz')).toBe(true);
  });
});

describe('command checker infra (stub sandbox)', () => {
  async function runCommandWith(sandbox: CheckerContext['sandbox']) {
    return runChecker({ kind: 'command', run: 'true' }, baseCtx({ sandbox }));
  }

  it('isAvailable false → infra true', async () => {
    const r = await runCommandWith(
      stubSandbox(
        async () => ({ stdout: '', stderr: 'Docker not available', exitCode: 1 }),
        () => false,
      ),
    );
    expect(r.infra).toBe(true);
  });

  it('Cannot connect to the Docker daemon → infra true', async () => {
    const r = await runCommandWith(
      stubSandbox(async () => ({
        stdout: '',
        stderr: 'Cannot connect to the Docker daemon',
        exitCode: 1,
      })),
    );
    expect(r.infra).toBe(true);
    expect(r.pass).toBe(false);
  });

  it('image pull failure → infra true', async () => {
    const r = await runCommandWith(
      stubSandbox(async () => ({
        stdout: '',
        stderr: 'Error response from daemon: pull access denied',
        exitCode: 125,
      })),
    );
    expect(r.infra).toBe(true);
  });

  it('checker script non-zero exit → infra false', async () => {
    const r = await runCommandWith(
      stubSandbox(async () => ({ stdout: '', stderr: 'tests failed', exitCode: 2 })),
    );
    expect(r.infra).toBe(false);
    expect(r.pass).toBe(false);
  });

  it('checker command timeout → infra false, pass false', async () => {
    const r = await runCommandWith(
      stubSandbox(async () => {
        throw new Error('Docker command timed out after 1000ms');
      }),
    );
    expect(r.infra).toBe(false);
    expect(r.pass).toBe(false);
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

  it('sums graderCostUsd from rubric children', async () => {
    async function* complete() {
      yield { type: 'text_delta' as const, text: '1' };
      yield {
        type: 'usage' as const,
        usage: { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.01 },
      };
    }
    const judge: LLMProvider = {
      name: 'stub',
      model: 'judge',
      maxContextTokens: 1,
      supportsCaching: false,
      supportsThinking: false,
      complete,
    };
    const r = await runChecker(
      {
        all: [
          { kind: 'answer', run: JSON.stringify({ match: 'exact', expected: 'ok' }) },
          { kind: 'rubric', run: 'good' },
        ],
      },
      baseCtx({ judge, agentModel: 'agent', finalText: 'ok' }),
    );
    expect(r.pass).toBe(true);
    expect(r.graderCostUsd).toBeCloseTo(0.01);
  });
});

describe('probeArgv run quoting', () => {
  it("preserves single quotes in bash -c 'echo hi'", () => {
    const argv = probeArgv({
      verb: 'run',
      command: "bash -c 'echo hi'",
      exitCode: 0,
    });
    expect(argv[2]).toContain("bash -c '\\''echo hi'\\''");
  });
});
