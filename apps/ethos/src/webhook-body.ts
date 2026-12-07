import type { IncomingMessage } from 'node:http';

/** A mission hook body larger than this is answered 413 (MSN-006); other hooks are not capped here. */
export const MISSION_BODY_MAX_BYTES = 1024 * 1024;

/** The body passed `maxBytes`; the rest was read and dropped so the sender gets its 413. */
export class BodyTooLargeError extends Error {
  constructor() {
    super('body too large');
  }
}

/**
 * Reads a request body as text. With `maxBytes`, a longer body is not buffered past the cap: the
 * remainder is drained and discarded, then the promise rejects with `BodyTooLargeError`, so the
 * caller can answer 413 on a connection that is still open. Once more than twice the cap has
 * arrived the request is destroyed instead (no 413 for that sender). Pinned by
 * `__tests__/webhook-mission-route.test.ts`, "a body over 1 MiB is 413", and
 * `__tests__/webhook-body.test.ts`.
 */
export function readBody(
  req: IncomingMessage,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size <= maxBytes) chunks.push(buf);
      else if (size > 2 * maxBytes) {
        // A sender that keeps going past twice the cap gets no 413: the connection is cut.
        chunks.length = 0;
        req.destroy();
        reject(new BodyTooLargeError());
      }
    });
    req.on('end', () =>
      size > maxBytes ? reject(new BodyTooLargeError()) : resolve(Buffer.concat(chunks).toString()),
    );
    req.on('error', reject);
  });
}
