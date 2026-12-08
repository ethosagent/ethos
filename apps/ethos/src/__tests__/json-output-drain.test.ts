// A large `--json` document piped to `jq` was cut at the pipe buffer (~64 KB) when the process exited
// before stdout drained. Enforcer: `writeStdout` (json-output.ts) resolves only once the stream has
// taken the whole payload (its write callback), so the caller awaits it before the process can exit.

import { describe, expect, it } from 'vitest';
import { writeStdout } from '../json-output';

describe('writeStdout', () => {
  it('resolves only after the stream accepted the whole payload', async () => {
    const chunks: string[] = [];
    let release: (() => void) | undefined;
    const slow = {
      write(s: string, cb: (err?: Error | null) => void): boolean {
        // A pipe with a small buffer: the data is taken later, not at the call.
        release = () => {
          chunks.push(s);
          cb();
        };
        return false;
      },
    };
    const payload = 'x'.repeat(200_000);
    let done = false;
    const p = writeStdout(payload, slow).then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    expect(chunks).toEqual([]);
    release?.();
    await p;
    expect(done).toBe(true);
    expect(chunks.join('')).toBe(payload);
  });

  it('rejects when the stream reports a write error', async () => {
    const broken = {
      write(_s: string, cb: (err?: Error | null) => void): boolean {
        cb(new Error('EPIPE'));
        return true;
      },
    };
    await expect(writeStdout('x', broken)).rejects.toThrow('EPIPE');
  });
});
