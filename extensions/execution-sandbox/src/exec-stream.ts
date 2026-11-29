// Drain an exec stream into its text and exit code. Used by the seeder's exec
// (manager.ts `runSeed`) and re-exported from ./testing for tests.

import type { ExecChunk } from '@ethosagent/types';

export interface CollectedExec {
  stdout: string;
  stderr: string;
  /** The exit chunk's code; -1 when the stream ended without one. */
  code: number;
}

export async function collectExec(chunks: AsyncIterable<ExecChunk>): Promise<CollectedExec> {
  let stdout = '';
  let stderr = '';
  let code = -1;
  for await (const c of chunks) {
    if (c.stream === 'exit') code = c.code;
    else if (c.stream === 'stdout') stdout += c.data;
    else stderr += c.data;
  }
  return { stdout, stderr, code };
}
