// OCI distribution digest lookup for `ethos eval import` (plan 02b D3, O5a):
// `HEAD /v2/<repo>/manifests/<tag>` with an anonymous bearer token, reading
// `Docker-Content-Digest`. No image is pulled, so the lookup costs no layers
// and no Docker Hub pull-rate quota. Pinned by `__tests__/eval-registry-digest.test.ts`.

import { EthosError } from '@ethosagent/types';
import { z } from 'zod';

/** The slice of `fetch` the import uses; injected so tests have no network. */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const DOCKER_HUB_HOST = 'registry-1.docker.io';

/**
 * Token hosts a registry may send its bearer realm to besides itself; pinned by
 * 'resolveImageDigest realm' and 'resolveImageDigest docker.io alias'. A registry whose realm
 * host differs and is not listed (GitLab: registry.gitlab.com -> gitlab.com) is refused by `realmUrl`.
 */
const KNOWN_AUTH_HOSTS: Readonly<Record<string, readonly string[]>> = {
  [DOCKER_HUB_HOST]: ['auth.docker.io'],
  'index.docker.io': ['auth.docker.io'],
};

/** Each registry request (HEAD or token) gives up after this; pinned by `eval-registry-digest.test.ts`. */
export const REGISTRY_TIMEOUT_MS = 30_000;
const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const DigestHeader = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const TokenResponse = z
  .object({ token: z.string().min(1).optional(), access_token: z.string().min(1).optional() })
  .refine((t) => t.token !== undefined || t.access_token !== undefined);
const Challenge = z.object({
  realm: z.url(),
  service: z.string().optional(),
  scope: z.string().optional(),
});

export interface ImageRef {
  host: string;
  repo: string;
  /** The ref without its tag; what `name@sha256:…` is built from. */
  name: string;
  tag: string;
}

/** `[host/]repo:tag`; a first segment with `.` or `:` (or `localhost`) is a registry host, else Docker Hub. */
export function parseImageRef(ref: string): ImageRef {
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  if (colon <= slash) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `image ref ${JSON.stringify(ref)} has no tag`,
      action: 'Use name:tag, e.g. swebench/sweb.eval.x86_64.<id>:latest.',
    });
  }
  const name = ref.slice(0, colon);
  const tag = ref.slice(colon + 1);
  const first = name.split('/')[0] ?? '';
  const explicitHost = name.includes('/') && (/[.:]/.test(first) || first === 'localhost');
  if (explicitHost) return { host: first, repo: name.slice(first.length + 1), name, tag };
  return {
    host: DOCKER_HUB_HOST,
    repo: name.includes('/') ? name : `library/${name}`,
    name,
    tag,
  };
}

function lookupError(ref: string, cause: string, details?: unknown): EthosError {
  return new EthosError({
    code: 'INVALID_INPUT',
    cause: `cannot resolve a digest for ${ref}: ${cause}`,
    action:
      'Check the network and evalSuite.public.swebenchVerified.registry, then re-run the import.',
    ...(details !== undefined ? { details } : {}),
  });
}

/** The token URL a challenge names, refused unless https on the registry host or its known auth host. */
function realmUrl(ref: string, host: string, realm: string): URL {
  const url = new URL(realm);
  if (url.protocol !== 'https:') {
    throw lookupError(ref, `bearer realm ${url.origin} is not https`);
  }
  const allowed = [host, ...(KNOWN_AUTH_HOSTS[host] ?? [])];
  if (!allowed.includes(url.host)) {
    throw lookupError(
      ref,
      `bearer realm host ${url.host} is neither registry ${host} nor its auth host`,
    );
  }
  return url;
}

function parseChallenge(header: string | null): z.infer<typeof Challenge> | null {
  if (header === null || !/^bearer\s/i.test(header)) return null;
  const fields: Record<string, string> = {};
  for (const m of header.matchAll(/(\w+)="([^"]*)"/g)) fields[m[1] ?? ''] = m[2] ?? '';
  const parsed = Challenge.safeParse(fields);
  return parsed.success ? parsed.data : null;
}

/** `name@sha256:…` of the manifest (or index) `ref` points at; each request times out after `timeoutMs`. */
export async function resolveImageDigest(
  fetch: FetchLike,
  ref: string,
  timeoutMs: number = REGISTRY_TIMEOUT_MS,
): Promise<string> {
  const { host, repo, name, tag } = parseImageRef(ref);
  const url = `https://${host}/v2/${repo}/manifests/${tag}`;
  const timed = async (target: string, init: RequestInit = {}): Promise<Response> => {
    try {
      return await fetch(target, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      const why = timedOut
        ? `request timed out after ${timeoutMs} ms`
        : err instanceof Error
          ? err.message
          : String(err);
      // EthosError.cause is the message string, so the original error rides in `details`.
      throw lookupError(ref, `registry ${host}: ${why}`, { original: err });
    }
  };
  const head = (auth?: string) =>
    timed(url, {
      method: 'HEAD',
      headers: { Accept: MANIFEST_ACCEPT, ...(auth !== undefined ? { Authorization: auth } : {}) },
    });

  let res = await head();
  if (res.status === 401) {
    const challenge = parseChallenge(res.headers.get('www-authenticate'));
    if (challenge === null)
      throw lookupError(ref, 'registry answered 401 without a bearer challenge');
    const tokenUrl = realmUrl(ref, host, challenge.realm);
    if (challenge.service !== undefined) tokenUrl.searchParams.set('service', challenge.service);
    tokenUrl.searchParams.set('scope', challenge.scope ?? `repository:${repo}:pull`);
    const tokenRes = await timed(tokenUrl.toString());
    if (!tokenRes.ok) throw lookupError(ref, `token endpoint answered ${tokenRes.status}`);
    const token = TokenResponse.safeParse(await tokenRes.json().catch(() => null));
    if (!token.success) throw lookupError(ref, 'token endpoint returned no token');
    res = await head(`Bearer ${token.data.token ?? token.data.access_token}`);
  }
  if (!res.ok) throw lookupError(ref, `registry answered ${res.status}`);
  const digest = DigestHeader.safeParse(res.headers.get('docker-content-digest'));
  if (!digest.success) throw lookupError(ref, 'no valid Docker-Content-Digest header');
  return `${name}@${digest.data}`;
}
