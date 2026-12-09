// Security review M3: a box's stdout is read into host memory, so `inBox` takes a byte cap, aborts the
// exec when it is exceeded and answers `overCap` instead of buffering on. Enforcers: `inBox`
// (mission-docker-host.ts) and `createBundleTransfer` (mission-git-transfer.ts, `bundle_too_large`).
import type { ExecChunk } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { inBox } from '../mission-docker-host';
import { createBundleTransfer } from '../mission-git-transfer';

const MIB = 1024 * 1024;

/** A box that streams `total` chunks of `chunkBytes` of stdout and counts how many were pulled. */
function streamingBox(total: number, chunkBytes: number) {
  const seen = { pulled: 0, aborted: false, started: 0 };
  const data = 'A'.repeat(chunkBytes);
  const manager = {
    capabilities: { stdin: true },
    async exec(_key: string, _cmd: string, o: { signal?: AbortSignal }) {
      seen.started++;
      o.signal?.addEventListener('abort', () => {
        seen.aborted = true;
      });
      async function* chunks(): AsyncIterable<ExecChunk> {
        for (let i = 0; i < total; i++) {
          if (o.signal?.aborted) return;
          seen.pulled++;
          yield { stream: 'stdout', data };
          await Promise.resolve();
        }
        yield { stream: 'exit', code: 0 };
      }
      return { chunks: chunks() };
    },
  };
  return { seen, boxes: { managerFor: async () => manager as never } };
}

const call = { missionId: 'm1', key: 'goal:g1' };

describe('inBox stdout cap', () => {
  it('aborts the exec and answers overCap once the cap is passed, buffering nothing more', async () => {
    const { seen, boxes } = streamingBox(1000, 64 * 1024);
    const r = await inBox(boxes, ['cat', 'big'], { ...call, maxStdoutBytes: 256 * 1024 });
    expect(r).toMatchObject({ overCap: true, code: 126, stdout: '' });
    expect(seen.aborted).toBe(true);
    expect(seen.pulled).toBeLessThan(10);
  });

  it('has a default cap (1 MiB), so no caller reads an unbounded stdout', async () => {
    const { seen, boxes } = streamingBox(1000, 256 * 1024);
    const r = await inBox(boxes, ['cat', 'big'], call);
    expect(r).toMatchObject({ overCap: true });
    expect(seen.pulled).toBeLessThan(10);
  });

  it('answers the output as before when it is under the cap', async () => {
    const { boxes } = streamingBox(2, 1000);
    const r = await inBox(boxes, ['cat', 'x'], { ...call, maxStdoutBytes: MIB });
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBe(2000);
    expect(r.overCap).toBeUndefined();
  });
});

describe('createBundleTransfer: a box that streams without end', () => {
  it('is bundle_too_large, and the host stops reading at the cap', async () => {
    const { seen, boxes } = streamingBox(400, MIB);
    const transfer = createBundleTransfer({
      host: async () => {
        throw new Error('the host git must not run');
      },
      boxes,
      stagingDirOf: () => '/nonexistent/never-used.git',
    });
    const r = await transfer({
      missionId: 'm1',
      workspaceKey: 'goal:g1',
      branch: 'feat/x',
      sha: 'a'.repeat(40),
    });
    expect(r).toEqual({ ok: false, code: 'bundle_too_large' });
    expect(seen.aborted).toBe(true);
    // 64 MiB of bundle is ~85.4 MiB of base64: the read stops a chunk or two past that, not at 400 MiB.
    expect(seen.pulled).toBeLessThan(90);
    expect(seen.pulled).toBeGreaterThan(80);
  });
});
