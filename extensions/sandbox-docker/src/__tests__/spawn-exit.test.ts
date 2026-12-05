// A docker CLI killed by a signal closes with code null. It must surface as a
// failure (a rejection), never as exit 0, which a checker would read as a pass
// (final review round 2).

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const closes: Array<{ code: number | null; signal: NodeJS.Signals | null }> = [];

vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      kill: () => true,
    });
    const next = closes.shift() ?? { code: 0, signal: null };
    setImmediate(() => child.emit('close', next.code, next.signal));
    return child;
  },
}));

const { DockerSandbox } = await import('../index');

beforeEach(() => {
  closes.length = 0;
});

describe('DockerSandbox exit handling', () => {
  it('rejects when the docker CLI is killed by a signal (code null)', async () => {
    closes.push({ code: 0, signal: null }, { code: null, signal: 'SIGKILL' });
    const sandbox = new DockerSandbox();
    await sandbox.init();
    expect(sandbox.isAvailable()).toBe(true);
    await expect(sandbox.run('img', ['true'])).rejects.toThrow(/killed by signal SIGKILL/);
  });

  it('a signal-killed docker info leaves the sandbox unavailable', async () => {
    closes.push({ code: null, signal: 'SIGTERM' });
    const sandbox = new DockerSandbox();
    await sandbox.init();
    expect(sandbox.isAvailable()).toBe(false);
  });

  it('resolves a normal exit with its code', async () => {
    closes.push({ code: 0, signal: null }, { code: 3, signal: null });
    const sandbox = new DockerSandbox();
    await sandbox.init();
    await expect(sandbox.run('img', ['false'])).resolves.toMatchObject({ exitCode: 3 });
  });
});
