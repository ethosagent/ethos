import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WebhookHmacConfig } from './webhook-server';

export const DEFAULT_HMAC_HEADER = 'x-signature';
const DEFAULT_HMAC_ALGORITHM = 'sha256';

/** Constant-time compare of two hex digests. Guards length first for the same
 *  reason `authorized()` does — `timingSafeEqual` throws on a length
 *  mismatch, and a thrown check is a 500, not a rejection. */
function digestMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Verify a payload signature over the RAW request body.
 *
 * Accepts a match against `cfg.secret` or, when set, `cfg.previousSecret` —
 * the rotation window, so an operator can roll the sender's secret without a
 * synchronized cutover.
 */
export function hmacValid(
  rawBody: string,
  provided: string | undefined,
  cfg: WebhookHmacConfig,
): boolean {
  const signature = provided?.trim();
  if (!signature) return false;
  const algorithm = cfg.algorithm ?? DEFAULT_HMAC_ALGORITHM;
  const candidates = cfg.previousSecret ? [cfg.secret, cfg.previousSecret] : [cfg.secret];
  for (const secret of candidates) {
    let expected: string;
    try {
      expected = createHmac(algorithm, secret).update(rawBody).digest('hex');
    } catch {
      // `createHmac` throws on an algorithm OpenSSL doesn't know. Config
      // validation restricts the field to a small allowlist, but a hand-edited
      // file bypasses that — an unverifiable request is a rejected request,
      // never a 500 that tells the caller the server is broken.
      return false;
    }
    if (digestMatches(signature, expected)) return true;
  }
  return false;
}
