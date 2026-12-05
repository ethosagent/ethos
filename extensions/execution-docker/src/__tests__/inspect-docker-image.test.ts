// plan actionable-failures D7 — `inspectDockerImage` maps ONLY an explicit
// "No such image" to `missing`; every other outcome is `unknown`, which never
// blocks a run. Mocked spawn, no daemon.
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn(() => true);
}

let script: (c: FakeChild) => void = () => {};
let lastChild: FakeChild | undefined;
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const c = new FakeChild();
      lastChild = c;
      script(c);
      return c;
    }),
  };
});

const { inspectDockerImage } = await import('../index');

afterEach(() => vi.useRealTimers());

describe('inspectDockerImage', () => {
  it('exit 0 is present', async () => {
    script = (c) => setImmediate(() => c.emit('close', 0));
    expect(await inspectDockerImage('x@sha256:a')).toBe('present');
  });

  it('exit 1 with "No such image" is missing', async () => {
    script = (c) =>
      setImmediate(() => {
        c.stderr.emit('data', Buffer.from('Error: No such image: x@sha256:a'));
        c.emit('close', 1);
      });
    expect(await inspectDockerImage('x@sha256:a')).toBe('missing');
  });

  it('exit 1 with other stderr is unknown', async () => {
    script = (c) =>
      setImmediate(() => {
        c.stderr.emit('data', Buffer.from('Cannot connect to the Docker daemon'));
        c.emit('close', 1);
      });
    expect(await inspectDockerImage('x@sha256:a')).toBe('unknown');
  });

  it('a spawn error event is unknown', async () => {
    script = (c) => setImmediate(() => c.emit('error', new Error('ENOENT')));
    expect(await inspectDockerImage('x@sha256:a')).toBe('unknown');
  });

  it('a hang times out as unknown and kills the child', async () => {
    vi.useFakeTimers();
    script = () => {};
    const p = inspectDockerImage('x@sha256:a');
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await p).toBe('unknown');
    expect(lastChild?.kill).toHaveBeenCalled();
  });
});
