import { execFile } from 'node:child_process';
import type { DockerSandbox, ExecResult } from '@ethosagent/sandbox-docker';
import type { CompletionChunk, LLMProvider } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { type CheckerContext, resolveRubricJudge, runChecker } from '../checkers';
import { probeArgv } from '../checkers/files';
import {
  CHECKER_CPU_CAP,
  CHECKER_MEMORY_MB_CAP,
  checkerRunOptions,
  containerCommandLine,
  guardedCheckerArgv,
  isCheckerCommandTimeout,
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

describe('sandbox infra classification', () => {
  it('recognises the sandbox command timeout message', () => {
    expect(isCheckerCommandTimeout('Docker command timed out after 1000ms')).toBe(true);
    expect(
      isCheckerCommandTimeout('Cannot connect to the Docker daemon: connection timed out'),
    ).toBe(false);
  });
});

describe('infra comes from the docker layer, never container stderr (final review I2)', () => {
  const DAEMON = 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock';
  const command = (run: () => Promise<ExecResult>) =>
    runChecker(
      { kind: 'command', run: 'sh checker/check.sh' },
      baseCtx({ sandbox: stubSandbox(run) }),
    );

  it('a container exiting 1 that prints the daemon message is a fail, not infra', async () => {
    const r = await command(async () => ({ stdout: '', stderr: DAEMON, exitCode: 1 }));
    expect(r.infra).toBe(false);
    expect(r.pass).toBe(false);
  });

  it('an exit-0 run that prints the daemon message is a pass', async () => {
    const r = await command(async () => ({ stdout: '', stderr: DAEMON, exitCode: 0 }));
    expect(r.infra).toBe(false);
    expect(r.pass).toBe(true);
  });

  it('exit 125 with a daemon error (a pull or digest failure) is infra', async () => {
    const r = await command(async () => ({
      stdout: '',
      stderr: 'docker: Error response from daemon: manifest unknown.',
      exitCode: 125,
    }));
    expect(r.infra).toBe(true);
  });

  it('a thrown spawn ENOENT is infra', async () => {
    const r = await command(async () => {
      throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    });
    expect(r.infra).toBe(true);
  });

  it('a sandbox timeout stays a timeout, not infra', async () => {
    const r = await command(async () => {
      throw new Error('Docker command timed out after 5ms');
    });
    expect(r.infra).toBe(false);
    expect(r.detail).toMatch(/timed out/);
  });
});

describe('a container cannot forge a docker-layer exit (final review round 2, I2)', () => {
  // Stands in for `docker run`: the argv runs in a real `sh` and the
  // container's own exit code comes back unchanged, as docker passes it through.
  const hostShell = stubSandbox(
    async (_image, cmd) =>
      new Promise<ExecResult>((resolve) => {
        const [bin, ...args] = cmd;
        execFile(bin ?? 'false', args, (err, stdout, stderr) => {
          const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
          resolve({ stdout, stderr, exitCode: code });
        });
      }),
  );
  const inContainer = (run: string) =>
    runChecker({ kind: 'command', run }, baseCtx({ sandbox: hostShell }));

  it('a checker that exits 125 with "Error response from daemon" on stderr is a fail, not infra', async () => {
    const r = await inContainer("printf 'Error response from daemon: forged' >&2; exit 125");
    expect(r.infra).toBe(false);
    expect(r.pass).toBe(false);
  });

  it('a command missing inside the image (127 from inside) is a fail', async () => {
    const r = await inContainer('definitely-not-a-command-xyz');
    expect(r.infra).toBe(false);
    expect(r.pass).toBe(false);
  });

  it('a container exit 0 still passes through the guard', async () => {
    const r = await inContainer('exit 0');
    expect(r.pass).toBe(true);
  });

  it('a docker-layer 125, 126 or 127 (the docker CLI result) is infra', async () => {
    for (const exitCode of [125, 126, 127]) {
      const r = await runChecker(
        { kind: 'command', run: 'true' },
        baseCtx({
          sandbox: stubSandbox(async () => ({ stdout: '', stderr: 'docker: failed', exitCode })),
        }),
      );
      expect(r.infra, `exit ${exitCode}`).toBe(true);
    }
  });

  it('a docker CLI killed by a signal (a rejected run) is infra', async () => {
    const r = await runChecker(
      { kind: 'command', run: 'true' },
      baseCtx({
        sandbox: stubSandbox(async () => {
          throw new Error('Docker command killed by signal SIGKILL');
        }),
      }),
    );
    expect(r.infra).toBe(true);
  });
});

describe('checker sandbox resources (D10 ceiling)', () => {
  it('passes 3x the task memoryMb and cpu to the checker container', () => {
    const opts = checkerRunOptions(baseCtx({ memoryMb: 512, cpu: 1 }), 1000);
    expect(opts.memoryMb).toBe(1536);
    expect(opts.cpu).toBe(3);
  });

  it('caps the ceiling at the host caps', () => {
    const opts = checkerRunOptions(baseCtx({ memoryMb: 8192, cpu: 4 }), 1000);
    expect(opts.memoryMb).toBe(CHECKER_MEMORY_MB_CAP);
    expect(opts.cpu).toBe(CHECKER_CPU_CAP);
  });

  it('reaches sandbox.run from a command checker', async () => {
    const run = vi.fn<DockerSandbox['run']>(async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    await runChecker(
      { kind: 'command', run: 'true' },
      baseCtx({ memoryMb: 256, cpu: 0.5, sandbox: stubSandbox(run) }),
    );
    const opts = run.mock.calls[0]?.[2];
    expect(opts).toMatchObject({ memoryMb: 768, cpu: 1.5 });
  });
});

describe('containerCommandLine', () => {
  it('rewrites a bare leading checker/ token', () => {
    expect(containerCommandLine('checker/run.sh')).toBe('/checker/run.sh');
    expect(containerCommandLine('sh checker/run.sh arg')).toBe('sh /checker/run.sh arg');
  });

  it('leaves my-checker/x untouched', () => {
    expect(containerCommandLine('sh my-checker/x')).toBe('sh my-checker/x');
  });

  it('leaves an absolute /checker/a untouched', () => {
    expect(containerCommandLine('sh /checker/a')).toBe('sh /checker/a');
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

  it('docker run exiting 125 with Cannot connect to the Docker daemon → infra true', async () => {
    const r = await runCommandWith(
      stubSandbox(async () => ({
        stdout: '',
        stderr: 'docker: Cannot connect to the Docker daemon',
        exitCode: 125,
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
    async function* complete(): AsyncGenerator<CompletionChunk> {
      yield { type: 'text_delta', text: '1' };
      yield {
        type: 'usage',
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          estimatedCostUsd: 0.01,
        },
      };
    }
    const judge: LLMProvider = {
      name: 'stub',
      model: 'judge',
      maxContextTokens: 1,
      supportsCaching: false,
      supportsThinking: false,
      complete,
      countTokens: async () => 0,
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
