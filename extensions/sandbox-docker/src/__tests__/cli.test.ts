import { describe, expect, it } from 'vitest';
import { DockerSandbox, type ExecResult } from '../index';

type SpawnCall = {
  args: string[];
  stdin: string | undefined;
  timeoutMs: number;
  containerName: string | undefined;
  signal: AbortSignal | undefined;
};

/** Records `spawnRaw` calls instead of spawning docker. */
class RecordingSandbox extends DockerSandbox {
  readonly calls: SpawnCall[] = [];
  result: ExecResult = { stdout: 'ok', stderr: '', exitCode: 0 };

  protected override spawnRaw(
    args: string[],
    stdin: string | undefined,
    timeoutMs: number,
    containerName?: string,
    signal?: AbortSignal,
  ): Promise<ExecResult> {
    this.calls.push({ args, stdin, timeoutMs, containerName, signal });
    return Promise.resolve(this.result);
  }
}

describe('DockerSandbox.cli', () => {
  it.each(['create', 'cp', 'rm', 'image'])('runs the allowlisted subcommand %s', async (sub) => {
    const sandbox = new RecordingSandbox();
    const result = await sandbox.cli([sub, 'a', 'b']);
    expect(result).toEqual({ stdout: 'ok', stderr: '', exitCode: 0 });
    expect(sandbox.calls[0]?.args).toEqual(['docker', sub, 'a', 'b']);
  });

  it.each(['run', 'exec', 'kill', 'build', 'push', 'pull', 'system', '', '--privileged'])(
    'refuses the subcommand %j without spawning',
    async (sub) => {
      const sandbox = new RecordingSandbox();
      await expect(sandbox.cli([sub, 'x'])).rejects.toThrow(/not an allowed docker subcommand/);
      expect(sandbox.calls).toHaveLength(0);
    },
  );

  it('refuses an empty argument list', async () => {
    const sandbox = new RecordingSandbox();
    await expect(sandbox.cli([])).rejects.toThrow(/not an allowed docker subcommand/);
  });

  it('passes the timeout and abort signal through, with a default timeout', async () => {
    const sandbox = new RecordingSandbox();
    const controller = new AbortController();
    await sandbox.cli(['cp', 'a', 'b'], { timeoutMs: 1234, signal: controller.signal });
    await sandbox.cli(['rm', '-f', 'x']);
    expect(sandbox.calls[0]?.timeoutMs).toBe(1234);
    expect(sandbox.calls[0]?.signal).toBe(controller.signal);
    expect(sandbox.calls[0]?.stdin).toBeUndefined();
    expect(sandbox.calls[1]?.timeoutMs).toBe(120_000);
    expect(sandbox.calls[1]?.signal).toBeUndefined();
  });
});
