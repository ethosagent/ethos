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
      if (call.url.startsWith('https://auth.example/token')) {
        return Response.json({ token: 'tok-1' });
      }
      if (call.headers.authorization === 'Bearer tok-1') {
        return new Response(null, { status: 200, headers: { 'docker-content-digest': DIGEST } });
      }
      return new Response(null, {
        status: 401,
        headers: {
          'WWW-Authenticate':
            'Bearer realm="https://auth.example/token",service="registry.example",scope="repository:swebench/x:pull"',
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
      if (call.url.startsWith('https://auth.example/')) return Response.json({ access_token: 'a' });
      if (call.headers.authorization === 'Bearer a') {
        return new Response(null, { status: 200, headers: { 'docker-content-digest': DIGEST } });
      }
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer realm="https://auth.example/t"' },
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
      call.url.startsWith('https://auth.example/')
        ? Response.json({ nope: 1 })
        : new Response(null, {
            status: 401,
            headers: { 'www-authenticate': 'Bearer realm="https://auth.example/t"' },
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
