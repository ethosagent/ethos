// plan actionable-failures D13 / K4 — `probeDockerInfo` runs `docker info` and keeps its stderr, so
// `diagnose` can say WHY the daemon is unreachable. Read-only: one `docker info`, nothing else.
// Mocked spawn, no daemon.
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn(() => true);
}

let script: (c: FakeChild) => void = () => {};
let lastChild: FakeChild | undefined;
let lastArgs: unknown[] = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((...args: unknown[]) => {
      lastArgs = args;
      const c = new FakeChild();
      lastChild = c;
      script(c);
      return c;
    }),
  };
});

const { probeDockerInfo } = await import('../index');

afterEach(() => vi.useRealTimers());

describe('probeDockerInfo', () => {
  it('exit 0 is ok with no stderr, and runs exactly `docker info`', async () => {
    script = (c) => setImmediate(() => c.emit('close', 0));
    expect(await probeDockerInfo()).toEqual({ ok: true, stderr: '' });
    expect(lastArgs[0]).toBe('docker');
    expect(lastArgs[1]).toEqual(['info']);
  });

  it('a non-zero exit is not ok and carries the daemon stderr', async () => {
    script = (c) =>
      setImmediate(() => {
        c.stderr.emit(
          'data',
          Buffer.from('permission denied while trying to connect to the docker API'),
        );
        c.emit('close', 1);
      });
    const r = await probeDockerInfo();
    expect(r.ok).toBe(false);
    expect(r.stderr).toContain('permission denied');
  });

  it('caps stderr', async () => {
    script = (c) =>
      setImmediate(() => {
        c.stderr.emit('data', Buffer.from('x'.repeat(5000)));
        c.emit('close', 1);
      });
    expect((await probeDockerInfo()).stderr.length).toBeLessThanOrEqual(500);
  });

  it('a spawn error is not ok and says why', async () => {
    script = (c) => setImmediate(() => c.emit('error', new Error('spawn docker ENOENT')));
    const r = await probeDockerInfo();
    expect(r.ok).toBe(false);
    expect(r.stderr).toContain('ENOENT');
  });

  it('a hang times out, kills the child, and is not ok', async () => {
    vi.useFakeTimers();
    script = () => {};
    const p = probeDockerInfo();
    await vi.advanceTimersByTimeAsync(10_001);
    expect((await p).ok).toBe(false);
    expect(lastChild?.kill).toHaveBeenCalled();
  });
});
