import { EthosError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  type FetchLike,
  parseImageRef,
  REGISTRY_TIMEOUT_MS,
  resolveImageDigest,
} from '../eval-registry-digest';

const DIGEST = `sha256:${'c'.repeat(64)}`;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function recordingFetch(handler: (call: Call) => Response): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const call = { url, method: init?.method ?? 'GET', headers };
    calls.push(call);
    return handler(call);
  };
  return { fetch, calls };
}

describe('parseImageRef', () => {
  it('maps a Docker Hub ref to registry-1.docker.io', () => {
    expect(parseImageRef('swebench/sweb.eval.x86_64.a_1776_b-1:latest')).toEqual({
      host: 'registry-1.docker.io',
      repo: 'swebench/sweb.eval.x86_64.a_1776_b-1',
      name: 'swebench/sweb.eval.x86_64.a_1776_b-1',
      tag: 'latest',
    });
  });

  it('keeps an explicit registry host and splits the tag after the last slash', () => {
    expect(parseImageRef('localhost:5000/acme/x:v1')).toEqual({
      host: 'localhost:5000',
      repo: 'acme/x',
      name: 'localhost:5000/acme/x',
      tag: 'v1',
    });
  });

  it('refuses a ref with no tag', () => {
    expect(() => parseImageRef('ghcr.io/acme/x')).toThrow(/tag/);
  });
});

describe('resolveImageDigest', () => {
  it('HEADs the manifest with index and manifest-list Accept types and returns name@digest', async () => {
    const { fetch, calls } = recordingFetch(
      () => new Response(null, { status: 200, headers: { 'Docker-Content-Digest': DIGEST } }),
    );
    const out = await resolveImageDigest(fetch, 'ghcr.io/acme/x:latest');
    expect(out).toBe(`ghcr.io/acme/x@${DIGEST}`);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://ghcr.io/v2/acme/x/manifests/latest');
    expect(calls[0]?.method).toBe('HEAD');
    expect(calls[0]?.headers.accept).toContain('application/vnd.oci.image.index.v1+json');
    expect(calls[0]?.headers.accept).toContain(
      'application/vnd.docker.distribution.manifest.list.v2+json',
    );
  });

  it('follows a bearer challenge with an anonymous token, then retries with it', async () => {
    const { fetch, calls } = recordingFetch((call) => {
      if (call.url.startsWith('https://auth.docker.io/token')) {
        return Response.json({ token: 'tok-1' });
      }
      if (call.headers.authorization === 'Bearer tok-1') {
        return new Response(null, { status: 200, headers: { 'docker-content-digest': DIGEST } });
      }
      return new Response(null, {
        status: 401,
        headers: {
          'WWW-Authenticate':
            'Bearer realm="https://auth.docker.io/token",service="registry.example",scope="repository:swebench/x:pull"',
        },
      });
    });
    const out = await resolveImageDigest(fetch, 'swebench/x:latest');
    expect(out).toBe(`swebench/x@${DIGEST}`);
    expect(calls.map((c) => c.method)).toEqual(['HEAD', 'GET', 'HEAD']);
    const tokenUrl = new URL(calls[1]?.url ?? '');
    expect(tokenUrl.searchParams.get('service')).toBe('registry.example');
    expect(tokenUrl.searchParams.get('scope')).toBe('repository:swebench/x:pull');
  });

  it('accepts access_token in the token response', async () => {
    const { fetch } = recordingFetch((call) => {
      if (call.url.startsWith('https://auth.docker.io/'))
        return Response.json({ access_token: 'a' });
      if (call.headers.authorization === 'Bearer a') {
        return new Response(null, { status: 200, headers: { 'docker-content-digest': DIGEST } });
      }
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://auth.docker.io/t"' },
      });
    });
    await expect(resolveImageDigest(fetch, 'swebench/x:latest')).resolves.toContain(DIGEST);
  });

  it('refuses a 404 naming the image', async () => {
    const { fetch } = recordingFetch(() => new Response(null, { status: 404 }));
    await expect(resolveImageDigest(fetch, 'swebench/gone:latest')).rejects.toThrow(
      /swebench\/gone:latest.*404/,
    );
  });

  it('refuses a missing or malformed Docker-Content-Digest header', async () => {
    const none = recordingFetch(() => new Response(null, { status: 200 }));
    await expect(resolveImageDigest(none.fetch, 'swebench/x:latest')).rejects.toThrow(/digest/);
    const bad = recordingFetch(
      () => new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:zz' } }),
    );
    await expect(resolveImageDigest(bad.fetch, 'swebench/x:latest')).rejects.toThrow(/digest/);
  });

  it('refuses a malformed token response and a 401 with no bearer challenge', async () => {
    const badToken = recordingFetch((call) =>
      call.url.startsWith('https://auth.docker.io/')
        ? Response.json({ nope: 1 })
        : new Response(null, {
            status: 401,
            headers: { 'www-authenticate': 'Bearer realm="https://auth.docker.io/t"' },
          }),
    );
    await expect(resolveImageDigest(badToken.fetch, 'swebench/x:latest')).rejects.toThrow(/token/);
    const basic = recordingFetch(
      () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="r"' } }),
    );
    await expect(resolveImageDigest(basic.fetch, 'swebench/x:latest')).rejects.toThrow(/401/);
  });
});

describe('resolveImageDigest timeout', () => {
  it('defaults each registry request to a 30 s timeout', () => {
    expect(REGISTRY_TIMEOUT_MS).toBe(30_000);
  });

  it('gives up on a registry that never answers', async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    await expect(resolveImageDigest(hang, 'acme/x:v1', 20)).rejects.toThrow(
      /cannot resolve a digest for acme\/x:v1: .*timed out after 20 ms/,
    );
  });
});

describe('resolveImageDigest realm', () => {
  const challengeFetch = (realm: string) =>
    recordingFetch((call) =>
      call.method === 'GET'
        ? Response.json({ token: 't' })
        : new Response(null, {
            status: 401,
            headers: { 'www-authenticate': `Bearer realm="${realm}"` },
          }),
    );

  it('refuses an http realm without requesting a token', async () => {
    const { fetch, calls } = challengeFetch('http://auth.docker.io/token');
    await expect(resolveImageDigest(fetch, 'swebench/x:latest')).rejects.toThrow(/https/);
    expect(calls.map((c) => c.method)).toEqual(['HEAD']);
  });

  it('refuses a realm on a host that is neither the registry nor its auth host', async () => {
    const { fetch, calls } = challengeFetch('https://evil.example/token');
    await expect(resolveImageDigest(fetch, 'swebench/x:latest')).rejects.toThrow(
      /realm host evil\.example/,
    );
    expect(calls.map((c) => c.method)).toEqual(['HEAD']);
    const ghcr = challengeFetch('https://auth.docker.io/token');
    await expect(resolveImageDigest(ghcr.fetch, 'ghcr.io/acme/x:latest')).rejects.toThrow(
      /realm host auth\.docker\.io/,
    );
  });

  it('accepts a realm on the registry host itself', async () => {
    const { fetch } = recordingFetch((call) => {
      if (call.method === 'GET') return Response.json({ token: 'g' });
      if (call.headers.authorization === 'Bearer g') {
        return new Response(null, { status: 200, headers: { 'docker-content-digest': DIGEST } });
      }
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token"' },
      });
    });
    await expect(resolveImageDigest(fetch, 'ghcr.io/acme/x:latest')).resolves.toContain(DIGEST);
  });
});

describe('resolveImageDigest docker.io alias', () => {
  it('accepts index.docker.io with the auth.docker.io realm', async () => {
    const { fetch } = recordingFetch((call) => {
      if (call.method === 'GET') return Response.json({ token: 'g' });
      if (call.headers.authorization === 'Bearer g') {
        return new Response(null, { status: 200, headers: { 'docker-content-digest': DIGEST } });
      }
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://auth.docker.io/token"' },
      });
    });
    await expect(resolveImageDigest(fetch, 'index.docker.io/acme/x:latest')).resolves.toContain(
      DIGEST,
    );
  });

  it('refuses a registry whose realm host differs from its own (GitLab)', async () => {
    const { fetch } = challengeFetchFor('https://gitlab.com/jwt/auth');
    await expect(resolveImageDigest(fetch, 'registry.gitlab.com/acme/x:latest')).rejects.toThrow(
      /realm host gitlab\.com/,
    );
  });
});

function challengeFetchFor(realm: string) {
  return recordingFetch(
    () =>
      new Response(null, {
        status: 401,
        headers: { 'www-authenticate': `Bearer realm="${realm}"` },
      }),
  );
}

describe('resolveImageDigest fetch rejection', () => {
  it('wraps a rejected fetch in an EthosError naming the image and registry, keeping the original', async () => {
    const original = new TypeError('fetch failed');
    const failing: FetchLike = async () => {
      throw original;
    };
    const err = await resolveImageDigest(failing, 'ghcr.io/acme/x:v1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EthosError);
    if (!(err instanceof EthosError)) return;
    expect(err.cause).toMatch(/ghcr\.io\/acme\/x:v1/);
    expect(err.cause).toMatch(/registry ghcr\.io/);
    expect(err.cause).toMatch(/fetch failed/);
    expect(err.details).toEqual({ original });
  });
});
