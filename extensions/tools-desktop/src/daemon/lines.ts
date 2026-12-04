import type { Readable, Writable } from 'node:stream';
import type { Desktopd, Reply } from './types';

export const MAX_LINE_BYTES = 8 * 1024 * 1024;

function encode(reply: Reply): string {
  return `${JSON.stringify(reply)}\n`;
}

/**
 * NDJSON loop. One request per line, one reply per line, answered strictly in
 * order. A line over `maxLineBytes` is answered with `too_large` and skipped to
 * its newline; the loop keeps running. Resolves when `input` ends and every
 * reply has been written.
 */
export async function serve(
  input: Readable,
  output: Writable,
  daemon: Desktopd,
  opts: { maxLineBytes?: number } = {},
): Promise<void> {
  const max = opts.maxLineBytes ?? MAX_LINE_BYTES;
  let chain: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<Reply | undefined>): void => {
    chain = chain.then(async () => {
      const reply = await work();
      if (reply === undefined) return;
      await new Promise<void>((resolve) => output.write(encode(reply), () => resolve()));
    });
  };
  const tooLarge = (): void =>
    enqueue(async () => ({
      id: null,
      ok: false,
      code: 'too_large',
      error: `line exceeds ${max} bytes`,
    }));
  const dispatch = (line: Buffer): void =>
    enqueue(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.toString('utf8'));
      } catch {
        return { id: null, ok: false, code: 'input_invalid', error: 'line is not valid JSON' };
      }
      return daemon.handle(parsed);
    });

  let pending: Buffer[] = [];
  let pendingLen = 0;
  let discarding = false;
  for await (const chunk of input) {
    let rest: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    while (rest.length > 0) {
      const nl = rest.indexOf(0x0a);
      const segment = nl === -1 ? rest : rest.subarray(0, nl);
      rest = nl === -1 ? Buffer.alloc(0) : rest.subarray(nl + 1);
      if (discarding) {
        if (nl !== -1) discarding = false;
        continue;
      }
      if (pendingLen + segment.length > max) {
        tooLarge();
        pending = [];
        pendingLen = 0;
        discarding = nl === -1;
        continue;
      }
      if (nl === -1) {
        pending.push(segment);
        pendingLen += segment.length;
        continue;
      }
      const line = Buffer.concat([...pending, segment]);
      pending = [];
      pendingLen = 0;
      if (line.length > 0) dispatch(line);
    }
  }
  await chain;
}
