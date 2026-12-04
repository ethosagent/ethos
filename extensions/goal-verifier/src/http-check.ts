import type { safeFetch } from '@ethosagent/safety-network';
import type { HttpCheck } from '@ethosagent/types';
import { DEFAULT_TIMEOUT_SEC } from './spec';

const MAX_BODY_BYTES = 1024 * 1024;
const SECRET_RE = /^\$\{secrets:([A-Za-z0-9_./-]+)\}$/;
const SECRET_OPEN = ['$', '{secrets:'].join('');

export interface HttpCheckDeps {
  fetch: typeof safeFetch;
  /** Receives the secret NAME (the part inside `${secrets:...}`). null = unknown secret. */
  resolveSecret: (name: string) => Promise<string | null>;
}

export interface HttpCheckResult {
  status: number | null;
  body: string;
  truncated: boolean;
  error?: string;
}

const fail = (error: string): HttpCheckResult => ({
  status: null,
  body: '',
  truncated: false,
  error,
});

/**
 * Runs on the runner host through safeFetch (scheme, cloud-metadata, private-network and redirect
 * checks, connection pinning), never inside a container. Private targets need
 * `allowPrivateNetwork`; cloud metadata is refused regardless. Matching is the caller's job.
 * Never throws: every failure is `{ status: null, error }`.
 * A request that carries a secret reference never follows redirects (a 3xx surfaces as an error
 * result), so a secret header cannot be forwarded cross-origin.
 * Limits: header CRLF is not checked here (fetch rejects it); a secret that resolves to the
 * check's own output is not redacted here (EvidenceStore redacts exact secret values on write).
 */
export async function runHttpCheck(
  c: HttpCheck,
  deps: HttpCheckDeps,
  signal: AbortSignal,
): Promise<HttpCheckResult> {
  const headers: Record<string, string> = {};
  // Any secret reference (header, body or URL) means a redirect could carry it to another origin
  // (safeFetch strips only authorization/cookie headers), so no redirect is followed at all:
  // `maxRedirects: 1` is one hop, i.e. the request itself. Pinned by http-check.test.ts.
  const carriesSecret =
    c.url.includes(SECRET_OPEN) ||
    (c.body?.includes(SECRET_OPEN) ?? false) ||
    Object.values(c.headers ?? {}).some((v) => v.includes(SECRET_OPEN));
  for (const [k, v] of Object.entries(c.headers ?? {})) {
    const m = SECRET_RE.exec(v);
    if (!m) {
      headers[k] = v;
      continue;
    }
    const name = m[1] ?? '';
    let secret: string | null;
    try {
      secret = await deps.resolveSecret(name);
    } catch (err) {
      return fail(
        `secret ${name} could not be read: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (secret === null) return fail(`secret ${name} is not set`);
    headers[k] = secret;
  }

  const timeout = AbortSignal.timeout((c.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000);
  const merged = AbortSignal.any([signal, timeout]);
  try {
    const r = await deps.fetch(c.url, {
      policy: { allow_private_urls: c.allowPrivateNetwork === true },
      ...(carriesSecret ? { maxRedirects: 1 } : {}),
      init: {
        method: c.method,
        headers,
        ...(c.body !== undefined && c.method === 'POST' ? { body: c.body } : {}),
        signal: merged,
      },
    });
    if (!r.ok) {
      return fail(
        carriesSecret && /redirect hops/.test(r.reason)
          ? 'the server answered with a redirect, which is not followed when the request carries a secret'
          : r.reason,
      );
    }
    const { body, truncated } = await readCapped(r.response, merged);
    return { status: r.response.status, body, truncated };
  } catch (err) {
    return fail(
      merged.aborted ? 'aborted or timed out' : err instanceof Error ? err.message : String(err),
    );
  }
}

async function readCapped(
  res: Response,
  signal: AbortSignal,
): Promise<{ body: string; truncated: boolean }> {
  if (!res.body) return { body: '', truncated: false };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    if (signal.aborted) throw new Error('aborted or timed out');
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > MAX_BODY_BYTES) {
      parts.push(value.subarray(0, MAX_BODY_BYTES - total));
      total = MAX_BODY_BYTES;
      truncated = true;
      await reader.cancel();
      break;
    }
    parts.push(value);
    total += value.byteLength;
  }
  return { body: Buffer.concat(parts).toString('utf-8'), truncated };
}
