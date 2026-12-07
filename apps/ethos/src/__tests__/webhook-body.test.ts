// MSN-006: a body past the cap is drained for a 413, but a sender that keeps going past twice the
// cap loses its connection. Enforcer: `readBody` (../webhook-body.ts).
import type { IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { BodyTooLargeError, readBody } from '../webhook-body';

const asReq = (s: PassThrough): IncomingMessage => s as unknown as IncomingMessage;
// autoDestroy off, so `destroyed` is true only when `readBody` destroyed it.
const stream = (): PassThrough => new PassThrough({ autoDestroy: false });

describe('readBody', () => {
  it('reads a body within the cap', async () => {
    const s = stream();
    const p = readBody(asReq(s), 10);
    s.end('hello');
    expect(await p).toBe('hello');
  });

  it('a body between the cap and twice the cap is drained, rejected, and the stream is kept', async () => {
    const s = stream();
    const p = readBody(asReq(s), 10);
    s.end('x'.repeat(15));
    await expect(p).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(s.destroyed).toBe(false);
  });

  it('destroys the request once received bytes pass twice the cap', async () => {
    const s = stream();
    const p = readBody(asReq(s), 10);
    s.write('x'.repeat(21));
    await expect(p).rejects.toBeInstanceOf(BodyTooLargeError);
    expect(s.destroyed).toBe(true);
  });
});
