// plan actionable-failures §4.8 — `pullDockerImage` (the one thing `apply_remedy` runs). The real
// `docker` is never spawned: `node:child_process` is mocked.
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}

const spawned: string[][] = [];
let script: (c: FakeChild) => void = () => {};
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((_cmd: string, args: string[]) => {
      spawned.push(args);
      const child = new FakeChild();
      setImmediate(() => script(child));
      return child;
    }),
  };
});

const { pullDockerImage } = await import('../index');
const REF = `node@sha256:${'a'.repeat(64)}`;

describe('pullDockerImage', () => {
  it('runs `docker pull <ref>` and streams lines to onProgress', async () => {
    spawned.length = 0;
    script = (c) => {
      c.stdout.emit('data', Buffer.from('abc: Pulling fs layer\nabc: Download complete\n'));
      c.emit('close', 0);
    };
    const lines: string[] = [];
    const r = await pullDockerImage(REF, { onProgress: (l) => lines.push(l) });
    expect(spawned).toEqual([['pull', '--', REF]]);
    expect(r.ok).toBe(true);
    expect(lines).toEqual(['abc: Pulling fs layer', 'abc: Download complete']);
  });

  it('a non-zero exit is ok:false with the stderr', async () => {
    script = (c) => {
      c.stderr.emit('data', Buffer.from('denied: requested access to the resource is denied'));
      c.emit('close', 1);
    };
    const r = await pullDockerImage(REF);
    expect(r.ok).toBe(false);
    expect(r.output).toContain('denied');
  });

  it('refuses an unpinned ref without spawning', async () => {
    spawned.length = 0;
    const r = await pullDockerImage('node:22');
    expect(r.ok).toBe(false);
    expect(spawned).toEqual([]);
  });

  it('an abort kills the pull', async () => {
    let child: FakeChild | undefined;
    script = (c) => {
      child = c;
    };
    const ac = new AbortController();
    const p = pullDockerImage(REF, { signal: ac.signal });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    ac.abort();
    const r = await p;
    expect(r.ok).toBe(false);
    expect(child?.killed).toBe(true);
  });

  it('a hung pull is killed at the timeout with a truthful error', async () => {
    vi.useFakeTimers();
    try {
      let child: FakeChild | undefined;
      script = (c) => {
        child = c; // never closes
      };
      const p = pullDockerImage(REF);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1);
      const r = await p;
      expect(r.ok).toBe(false);
      expect(r.output).toMatch(/timed out/i);
      expect(child?.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
