import type { DockerSandbox, ExecResult } from '@ethosagent/sandbox-docker';
import type { CompletionChunk, LLMProvider } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { resolveRubricJudge, runChecker } from '../checkers';
import { guardedCheckerArgv } from '../checkers/sandbox-run';
import { baseCtx, stubSandbox } from './checkers-fixtures';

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

  it('a rubric checker with no judge configured is infra, not a scored fail', async () => {
    const r = await runChecker({ kind: 'rubric', run: 'good' }, baseCtx());
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(true);
  });

  it('same-model refusal stays a non-infra result', () => {
    const judge = { model: 'same', name: 'j', complete: vi.fn() };
    const refused = resolveRubricJudge(baseCtx({ judge: judge as never, agentModel: 'same' }));
    expect('pass' in refused && refused.infra).toBe(false);
  });

  it('records graderCostUsd from judge usage chunks', async () => {
    async function* complete(): AsyncGenerator<CompletionChunk> {
      yield { type: 'text_delta', text: '1' };
      yield {
        type: 'usage',
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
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
      countTokens: async () => 0,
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
      const run = vi.fn<DockerSandbox['run']>(async () => ({
        stdout: '',
        stderr: '',
        exitCode: 0,
      }));
      await runChecker({ kind: 'files', run: line }, baseCtx({ sandbox: stubSandbox(run) }));
      expect(run).toHaveBeenCalledOnce();
      // The probe runs inside the exit-code guard (`guardedCheckerArgv`).
      const cmd = (run.mock.calls[0]?.[1] ?? []).slice(4);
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
      expect(cmd).toEqual(guardedCheckerArgv(['cat', '/workspace/my file.json']));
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
      expect(cmd).toEqual(guardedCheckerArgv(['cat', '/workspace/ok.json;']));
      return { stdout: '"payload"', stderr: '', exitCode: 0 };
    });
    const r = await runChecker(
      { kind: 'state', run: 'json:ok.json;\n"payload"' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('json compares parsed values: key order and whitespace do not matter', async () => {
    const run = vi.fn(
      async (): Promise<ExecResult> => ({
        stdout: '{\n  "b": [1, 2],\n  "a": {"y": null, "x": true}\n}\n',
        stderr: '',
        exitCode: 0,
      }),
    );
    const r = await runChecker(
      { kind: 'state', run: 'json:state.json\n{"a":{"x":true,"y":null},"b":[1,2]}' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(true);
  });

  it('json fails (not infra) when values differ or array order differs', async () => {
    const run = vi.fn(
      async (): Promise<ExecResult> => ({ stdout: '{"b":[2,1]}', stderr: '', exitCode: 0 }),
    );
    const r = await runChecker(
      { kind: 'state', run: 'json:state.json\n{"b":[1,2]}' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(false);
  });

  it('json fails (not infra) when the actual file is not valid JSON', async () => {
    const run = vi.fn(
      async (): Promise<ExecResult> => ({ stdout: '{"ok":tru', stderr: '', exitCode: 0 }),
    );
    const r = await runChecker(
      { kind: 'state', run: 'json:state.json\n{"ok":true}' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );
    expect(r.pass).toBe(false);
    expect(r.infra).toBe(false);
    expect(r.detail).toContain('not valid JSON');
  });

  it('sqlite requires expected output and compares stdout', async () => {
    const run = vi.fn(async (_image: string, cmd: string[]): Promise<ExecResult> => {
      expect(cmd).toEqual(guardedCheckerArgv(['sqlite3', '/workspace/state.sqlite', 'SELECT 1']));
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
