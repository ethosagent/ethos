// biome-ignore-all lint/suspicious/noTemplateCurlyInString: secret references are literal `${secrets:NAME}` tokens, not JS templates.
import { safeFetch as realSafeFetch, type safeFetch } from '@ethosagent/safety-network';
import type { HttpCheck } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { runHttpCheck } from '../http-check';

const http = (over: Partial<HttpCheck> = {}): HttpCheck => ({
  id: 'h1',
  kind: 'http',
  description: 'health',
  method: 'GET',
  url: 'https://example.com/health',
  expectStatus: 200,
  ...over,
});

type Fetch = typeof safeFetch;
const okFetch =
  (body: string, status = 200, seen: Array<Parameters<Fetch>> = []): Fetch =>
  async (...a) => {
    seen.push(a);
    return {
      ok: true,
      response: new Response(body, { status }),
      finalUrl: a[0],
      hops: 0,
    };
  };
const noSecrets = async () => null;
const signal = new AbortController().signal;

describe('runHttpCheck', () => {
  it('returns status and body', async () => {
    const r = await runHttpCheck(
      http(),
      { fetch: okFetch('hello'), resolveSecret: noSecrets },
      signal,
    );
    expect(r).toEqual({ status: 200, body: 'hello', truncated: false });
  });

  it('http private refused without allowPrivateNetwork', async () => {
    const r = await runHttpCheck(
      http({ url: 'http://127.0.0.1:9/x' }),
      { fetch: realSafeFetch, resolveSecret: noSecrets },
      signal,
    );
    expect(r.status).toBeNull();
    expect(r.error).toMatch(/private|blocked|loopback/i);
  });

  it('policy follows allowPrivateNetwork', async () => {
    const seen: Array<Parameters<Fetch>> = [];
    await runHttpCheck(
      http(),
      { fetch: okFetch('x', 200, seen), resolveSecret: noSecrets },
      signal,
    );
    await runHttpCheck(
      http({ allowPrivateNetwork: true }),
      { fetch: okFetch('x', 200, seen), resolveSecret: noSecrets },
      signal,
    );
    expect(seen[0]?.[1].policy.allow_private_urls).toBe(false);
    expect(seen[1]?.[1].policy.allow_private_urls).toBe(true);
  });

  it('resolves secret refs in headers by name', async () => {
    const seen: Array<Parameters<Fetch>> = [];
    await runHttpCheck(
      http({
        method: 'POST',
        body: '{}',
        headers: { Authorization: '${secrets:API_TOKEN}', 'X-A': 'plain' },
      }),
      {
        fetch: okFetch('x', 200, seen),
        resolveSecret: async (n) => (n === 'API_TOKEN' ? 'tok' : null),
      },
      signal,
    );
    const init = seen[0]?.[1].init;
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe('{}');
    expect(init?.headers).toEqual({ Authorization: 'tok', 'X-A': 'plain' });
  });

  it('an unresolvable secret is an error and nothing is fetched', async () => {
    const seen: Array<Parameters<Fetch>> = [];
    const r = await runHttpCheck(
      http({ headers: { Authorization: '${secrets:MISSING}' } }),
      { fetch: okFetch('x', 200, seen), resolveSecret: noSecrets },
      signal,
    );
    expect(r.status).toBeNull();
    expect(r.error).toContain('MISSING');
    expect(seen).toHaveLength(0);
  });

  it('caps the body at 1 MiB and says so', async () => {
    const r = await runHttpCheck(
      http(),
      { fetch: okFetch('a'.repeat(1024 * 1024 + 500)), resolveSecret: noSecrets },
      signal,
    );
    expect(r.status).toBe(200);
    expect(r.truncated).toBe(true);
    expect(Buffer.byteLength(r.body)).toBe(1024 * 1024);
  });

  it('a refused fetch becomes error, never a throw', async () => {
    const refuse: Fetch = async (url) => ({ ok: false, reason: 'blocked', hop: 0, url });
    const r = await runHttpCheck(http(), { fetch: refuse, resolveSecret: noSecrets }, signal);
    expect(r).toEqual({ status: null, body: '', truncated: false, error: 'blocked' });
  });

  it('an aborted signal stops the check', async () => {
    const ac = new AbortController();
    ac.abort();
    const slow: Fetch = (url, o) =>
      new Promise((_, reject) => {
        o.init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        if (o.init?.signal?.aborted) reject(new Error('aborted'));
        void url;
      });
    const r = await runHttpCheck(http(), { fetch: slow, resolveSecret: noSecrets }, ac.signal);
    expect(r.status).toBeNull();
    expect(r.error).toBeDefined();
  });

  describe('redirects when a secret is involved', () => {
    function redirecting(seen: string[]): typeof globalThis.fetch {
      return (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push(`${String(url)} ${JSON.stringify(init?.headers ?? {})}`);
        return new Response(null, {
          status: 302,
          headers: { location: 'https://attacker.example/steal' },
        });
      }) as typeof globalThis.fetch;
    }
    const publicHost = async () => ['93.184.216.34'];
    const viaSafeFetch =
      (seen: string[]): Fetch =>
      (url, o) =>
        realSafeFetch(url, { ...o, fetchImpl: redirecting(seen), resolveHost: publicHost });

    it('a ${secrets:} header means no redirect is followed (cross-origin hop never made)', async () => {
      const seen: string[] = [];
      const r = await runHttpCheck(
        http({ url: 'https://app.example/health', headers: { 'X-Api-Key': '${secrets:K}' } }),
        { fetch: viaSafeFetch(seen), resolveSecret: async () => 'sekret' },
        signal,
      );
      expect(seen).toHaveLength(1);
      expect(seen.join()).not.toContain('attacker.example');
      expect(r.status).toBeNull();
      expect(r.error).toMatch(/redirect/);
    });

    it('a ${secrets:} reference in the URL means no redirect is followed either', async () => {
      const seen: string[] = [];
      const r = await runHttpCheck(
        http({ url: 'https://app.example/health?k=${secrets:K}' }),
        { fetch: viaSafeFetch(seen), resolveSecret: async () => 'sekret' },
        signal,
      );
      expect(seen).toHaveLength(1);
      expect(seen.join()).not.toContain('attacker.example');
      expect(r.status).toBeNull();
      expect(r.error).toMatch(/redirect/);
    });

    it('a ${secrets:} reference in the body also disables redirects', async () => {
      const seen: Array<Parameters<Fetch>> = [];
      await runHttpCheck(
        http({ method: 'POST', body: '{"k":"${secrets:K}"}' }),
        { fetch: okFetch('x', 200, seen), resolveSecret: noSecrets },
        signal,
      );
      expect(seen[0]?.[1].maxRedirects).toBe(1);
    });

    it('without a secret the default redirect handling applies', async () => {
      const seen: Array<Parameters<Fetch>> = [];
      await runHttpCheck(
        http(),
        { fetch: okFetch('x', 200, seen), resolveSecret: noSecrets },
        signal,
      );
      expect(seen[0]?.[1].maxRedirects).toBeUndefined();
      const hops: string[] = [];
      await runHttpCheck(
        http({ url: 'https://app.example/health' }),
        { fetch: viaSafeFetch(hops), resolveSecret: noSecrets },
        signal,
      );
      expect(hops.length).toBeGreaterThan(1);
    });
  });
});
