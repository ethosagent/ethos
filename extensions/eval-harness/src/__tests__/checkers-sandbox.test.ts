import { execFile } from 'node:child_process';
import type { DockerSandbox, ExecResult } from '@ethosagent/sandbox-docker';
import type { CompletionChunk, LLMProvider } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { type CheckerContext, runChecker } from '../checkers';
import { probeArgv } from '../checkers/files';
import {
  CHECKER_CPU_CAP,
  CHECKER_MEMORY_MB_CAP,
  checkerRunOptions,
  containerCommandLine,
  isCheckerCommandTimeout,
} from '../checkers/sandbox-run';
import { baseCtx, stubSandbox } from './checkers-fixtures';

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
