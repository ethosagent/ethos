// A replaying `fetch` over the recorded HTTP fixtures in ./fixtures (not a test file itself).
// Each call must match the next fixture's request (method, path, query, body, and the lease
// header when the fixture names one); a mismatch fails loudly with both sides.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FLY_API_BASE } from '../client';
import type { FetchLike } from '../client-like';

export interface Fixture {
  request: {
    method: string;
    path: string;
    query?: Record<string, string>;
    body?: unknown;
    headers?: Record<string, string>;
  };
  response: { status: number; body?: unknown; headers?: Record<string, string> };
}

export function fixture(name: string, patch: Partial<Fixture['request']> = {}): Fixture {
  const f: Fixture = JSON.parse(
    readFileSync(join(import.meta.dirname, 'fixtures', `${name}.json`), 'utf-8'),
  );
  return { ...f, request: { ...f.request, ...patch } };
}

/** `"<any>"` in an expected body matches any value; objects match key for key. */
export function bodyMatches(expected: unknown, actual: unknown): boolean {
  if (expected === '<any>') return true;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((e, i) => bodyMatches(e, actual[i]))
    );
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return false;
    const a = actual as Record<string, unknown>;
    const e = expected as Record<string, unknown>;
    return (
      Object.keys(e).length === Object.keys(a).length &&
      Object.entries(e).every(([k, v]) => k in a && bodyMatches(v, a[k]))
    );
  }
  return expected === actual;
}

export interface Seen {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

export function replayFetch(fixtures: Fixture[]): {
  fetch: FetchLike;
  seen: Seen[];
  left(): number;
} {
  const queue = [...fixtures];
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    seen.push({ method: init.method, url, headers: init.headers, body });
    const f = queue.shift();
    if (!f) throw new Error(`unexpected request ${init.method} ${url}`);
    const u = new URL(url);
    const want = f.request;
    const wantQuery = new URLSearchParams(want.query ?? {});
    wantQuery.sort();
    u.searchParams.sort();
    const ok =
      init.method === want.method &&
      `${u.origin}${u.pathname}` === `${new URL(FLY_API_BASE).origin}${want.path}` &&
      u.searchParams.toString() === wantQuery.toString() &&
      (want.body === undefined ? body === undefined : bodyMatches(want.body, body)) &&
      Object.entries(want.headers ?? {}).every(([k, v]) => init.headers[k] === v);
    if (!ok) {
      throw new Error(
        `request does not match fixture:\n  got  ${init.method} ${url} ${JSON.stringify(body)} ${JSON.stringify(init.headers)}\n  want ${JSON.stringify(want)}`,
      );
    }
    const text = f.response.body === undefined ? '' : JSON.stringify(f.response.body);
    return {
      status: f.response.status,
      headers: { get: (n) => f.response.headers?.[n.toLowerCase()] ?? null },
      text: async () => text,
    };
  };
  return { fetch, seen, left: () => queue.length };
}
