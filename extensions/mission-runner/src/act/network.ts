import { isIP } from 'node:net';
import {
  type NetworkPolicy,
  type SafeFetchError,
  type SafeFetchResult,
  safeFetch,
  validateUrl,
} from '@ethosagent/safety-network';
import type { MissionActor } from '@ethosagent/types';
import { localHostPort } from '../charter';
import type { MissionAudit } from '../tell/audit';
import { appendToolBlocked } from './blocked-audit';

// Plan D22 / Task 3.0: the ONE function every mission fetch goes through. It adds nothing to the
// SSRF guard and classifies no address itself: every hop is judged by `safeFetch` / `validateUrl`
// (packages/safety/network/src/safe-fetch.ts). What it adds is (a) a per-port loopback exemption
// read from the charter's `grant.network.allow`, (b) one `network_exempt` event per exempted
// request, (c) one `tool_blocked` event per refusal.

/** The `tool` a refused mission fetch is recorded under (`tool_blocked`, `gate: 'network'`). */
export const MISSION_FETCH_TOOL = 'mission_fetch';
/** Requests one call may issue, the first included. A caller may ask for fewer, never more. */
export const MISSION_FETCH_MAX_HOPS = 5;

/** `safeFetch`'s prefix for a request that was allowed and then failed on the wire (safe-fetch.ts, `safeFetch`). */
const TRANSPORT_PREFIX = 'fetch failed: ';
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie'];
/** What an exempt hop connects to. `localhost` is never resolved for it. */
const LOOPBACK = ['127.0.0.1', '::1'];
const loopbackOnly = async (): Promise<string[]> => [...LOOPBACK];

export interface MissionNetworkGrant {
  /** The charter's `grant.network.allow`. */
  allow: readonly string[];
  /** `Mission.grantVersion`, recorded on each `network_exempt` event. */
  grantVersion: number;
}

export interface MissionFetchDeps {
  missionId: string;
  /**
   * The mission's network grant, read once per call so a grant change applies to the next fetch.
   * `null` (or a throw) means no exemption: the call still runs, under the plain floor.
   */
  grant(): Promise<MissionNetworkGrant | null>;
  audit: Pick<MissionAudit, 'append'>;
  /** The deployment's host allow and deny lists. `allow_private_urls` is not taken from anyone. */
  policy?: Pick<NetworkPolicy, 'allow' | 'deny'>;
  /** Test seam. A request issued through it is NOT pinned to the validated address (see `safeFetch`). */
  fetchImpl?: typeof fetch;
  /** Test seam for hops that are not exempt. An exempt hop never resolves a name. */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

export interface MissionFetchOptions {
  init?: Omit<RequestInit, 'redirect'>;
  /** Requests allowed, the first included (as `safeFetch`); capped at `MISSION_FETCH_MAX_HOPS`. */
  maxRedirects?: number;
}

/**
 * The `grant.network.allow` entry that exempts `url`, or `null`. The entry is rebuilt from the
 * parsed URL (`localhost` or `127.0.0.1`, plus the explicit or scheme-default port) and must be in
 * `allow` verbatim, so a listed entry that is not loopback (`169.254.169.254:80`) can never match:
 * no URL produces it. `[::1]`, `localhost.`, another loopback address and another port are not the
 * entry. Pinned by `mission-network-allow.test.ts`, "localExemption".
 */
export function localExemption(url: string, allow: readonly string[]): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') return null;
  const port = u.port !== '' ? u.port : u.protocol === 'https:' ? '443' : '80';
  const entry = `${u.hostname}:${port}`;
  return localHostPort(entry) && allow.includes(entry) ? entry : null;
}

/** The host as the caller wrote it (lower case, no userinfo, no port); `null` when the text has no `scheme://authority`. */
function writtenHost(raw: string): string | null {
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(raw)?.[1];
  if (authority === undefined) return null;
  const host = authority.slice(authority.lastIndexOf('@') + 1).toLowerCase();
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1);
  const colon = host.lastIndexOf(':');
  return colon === -1 ? host : host.slice(0, colon);
}

/** Scheme, host and path only: userinfo and the query can carry a credential. */
function auditUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '(unparseable url)';
  }
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function withoutCredentials(init: MissionFetchOptions['init']): MissionFetchOptions['init'] {
  if (init?.headers === undefined) return init;
  const headers = new Headers(init.headers);
  for (const name of CREDENTIAL_HEADERS) headers.delete(name);
  return { ...init, headers };
}

/**
 * Fetches `initialUrl` for one mission. Fails closed; each line names what enforces it, and every
 * one is pinned by `mission-network-allow.test.ts`.
 *
 * - Private, loopback, link-local, unspecified (`0.0.0.0`, `::`), IPv4-mapped and cloud-metadata
 *   targets are refused by `validateUrl` inside `safeFetch`, on the literal host and on every
 *   address the name resolves to. This function always passes `allow_private_urls: false` unless
 *   the hop is exempt; a caller's policy is not read (`bindMissionFetch`).
 * - The exemption is `localExemption`: an exact `host:port` from `grant.network.allow`. On that
 *   hop only, `allow_private_urls` is true and the resolver is `loopbackOnly`, so the socket goes
 *   to 127.0.0.1 or ::1 whatever DNS or the hosts file says about `localhost`. Cloud metadata
 *   stays refused under `allow_private_urls` (`validateUrl`), so a listed metadata address is
 *   refused twice: no entry matches it, and the floor refuses it.
 * - DNS rebinding: `safeFetch`'s default path connects to the addresses it validated
 *   (`pinnedFetch`), with no second resolution. This function never passes `fetchImpl` unless the
 *   test seam is set.
 * - Redirects: each `safeFetch` call is one request (`maxRedirects: 1`); a redirect comes back as
 *   `hop === 1` with the resolved target, which goes round this loop again: exemption, floor and
 *   audit are decided per hop, at most `MISSION_FETCH_MAX_HOPS` requests. A non-http(s) target is
 *   refused by `checkScheme` in `validateUrl`. Credential headers are dropped once a redirect
 *   leaves the first origin. A hop is exempt only when every hop before it was (`local`), so a
 *   redirect from a public host to a declared port is refused like any other private target.
 * - An IPv4 host written in any form but canonical dotted decimal (decimal, octal, hex, short,
 *   percent-encoded, trailing dot) is refused here (`mission_fetch_encoded_ip`): the WHATWG parser
 *   would turn it into the address it encodes.
 * - Each exempt request appends `network_exempt` (url without query, entry, grant version, hop)
 *   BEFORE the request; if the append throws the request is not sent. Each refusal appends
 *   `tool_blocked` through `appendToolBlocked` (`gate: 'network'`).
 *
 * Limitations:
 * - A redirect `Location` is seen only after `safeFetch` resolved it with the WHATWG parser, so an
 *   encoded spelling there is judged as the address it encodes: a declared entry stays exempt,
 *   anything else private is refused by the floor.
 * - A request that was allowed and failed on the wire (`fetch failed: ...`) is returned, not
 *   audited as a refusal; its `network_exempt` row, if any, is already written.
 * - A lost `tool_blocked` row does not change the answer (the call stays refused).
 * - Method, body and non-credential headers are replayed on a redirect, as `safeFetch` does.
 */
export async function missionFetch(
  initialUrl: string,
  deps: MissionFetchDeps,
  opts: MissionFetchOptions = {},
): Promise<SafeFetchResult> {
  const asked = opts.maxRedirects ?? MISSION_FETCH_MAX_HOPS;
  const maxHops = Math.max(1, Math.min(Number.isFinite(asked) ? asked : 1, MISSION_FETCH_MAX_HOPS));
  const refuse = (code: string, reason: string, hop: number, url: string): SafeFetchError => {
    appendToolBlocked(deps.audit, deps.missionId, 'network', MISSION_FETCH_TOOL, code, {
      target: auditUrl(url),
    });
    return { ok: false, reason, hop, url };
  };

  let grant: MissionNetworkGrant | null;
  try {
    grant = await deps.grant();
  } catch {
    grant = null;
  }
  const base: NetworkPolicy = {
    ...(deps.policy?.allow ? { allow: deps.policy.allow } : {}),
    ...(deps.policy?.deny ? { deny: deps.policy.deny } : {}),
  };
  const firstOrigin = originOf(initialUrl);
  let url = initialUrl;
  let init = opts.init;
  /** True until a hop is not exempt: a public page cannot redirect a mission onto its own loopback port. */
  let local = true;

  for (let hop = 0; hop < maxHops; hop++) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return refuse('mission_fetch_invalid_url', 'the URL does not parse', hop, url);
    }
    if (isIP(parsed.hostname) === 4 && writtenHost(url) !== parsed.hostname) {
      return refuse(
        'mission_fetch_encoded_ip',
        `the host is an encoded spelling of '${parsed.hostname}'; write it in dotted decimal`,
        hop,
        url,
      );
    }

    // Only a chain that has been on declared loopback ports from its first request stays exempt.
    const entry: string | null = grant === null || !local ? null : localExemption(url, grant.allow);
    local = entry !== null;
    const policy: NetworkPolicy = { ...base, allow_private_urls: entry !== null };
    const resolveHost = entry !== null ? loopbackOnly : deps.resolveHost;
    if (entry !== null && grant !== null) {
      // Judge the exempt hop first, so a hop the floor or the deny list refuses leaves no
      // `network_exempt` row. `safeFetch` below runs the same check again before it connects.
      const pre = await validateUrl(url, policy, loopbackOnly);
      if (!pre.ok) return refuse('mission_fetch_blocked', pre.reason ?? 'blocked', hop, url);
      try {
        deps.audit.append({
          missionId: deps.missionId,
          kind: 'network_exempt',
          actor: `mission:${deps.missionId}` as MissionActor,
          payload: { url: auditUrl(url), entry, grant_version: grant.grantVersion, hop },
        });
      } catch {
        return refuse(
          'mission_fetch_audit_failed',
          'the network exemption could not be recorded, so the request was not sent',
          hop,
          url,
        );
      }
    }

    let r: SafeFetchResult;
    try {
      r = await safeFetch(url, {
        policy,
        maxRedirects: 1,
        ...(init ? { init } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(resolveHost ? { resolveHost } : {}),
      });
    } catch {
      // `safeFetch` throws only while resolving a `Location` it cannot parse.
      return refuse('mission_fetch_invalid_url', 'the redirect target does not parse', hop, url);
    }
    if (r.ok) return { ok: true, response: r.response, finalUrl: url, hops: hop };
    if (r.hop === 1) {
      // The one request `safeFetch` was allowed answered with a redirect; `r.url` is its target.
      if (originOf(r.url) !== firstOrigin) init = withoutCredentials(init);
      url = r.url;
      continue;
    }
    if (r.reason.startsWith(TRANSPORT_PREFIX)) return { ok: false, reason: r.reason, hop, url };
    return refuse('mission_fetch_blocked', r.reason, hop, url);
  }
  return refuse(
    'mission_fetch_redirect_limit',
    `exceeded ${maxHops} redirect hops; possible loop`,
    maxHops,
    url,
  );
}

export interface BoundMissionFetch {
  /** `missionFetch` in `safeFetch`'s shape (plan 03 `http` checks, `GoalVerifierDeps.fetch`). */
  safeFetch: typeof safeFetch;
  /** `missionFetch` in `fetch`'s shape (watcher `fetchFn`): throws instead of returning a refusal. */
  fetch: typeof fetch;
}

/**
 * `missionFetch` bound to one mission, in the two shapes its callers take. Of a caller's
 * `SafeFetchOptions` only `init` and `maxRedirects` are read: its `policy` (so
 * `allow_private_urls`), `fetchImpl` and `resolveHost` are dropped, so a check that sets
 * `allowPrivateNetwork` gains nothing on a mission goal. `fetch` ignores `init.redirect` and takes
 * a string or a `URL`, not a `Request`. Pinned by `mission-network-allow.test.ts`,
 * "bindMissionFetch".
 */
export function bindMissionFetch(deps: MissionFetchDeps): BoundMissionFetch {
  return {
    safeFetch: (url, o) =>
      missionFetch(url, deps, {
        ...(o.init ? { init: o.init } : {}),
        ...(o.maxRedirects !== undefined ? { maxRedirects: o.maxRedirects } : {}),
      }),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input !== 'string' && !(input instanceof URL)) {
        throw new TypeError('missionFetch takes a URL or a string, not a Request');
      }
      const rest: RequestInit = { ...init };
      delete rest.redirect;
      const r = await missionFetch(String(input), deps, { init: rest });
      if (r.ok) return r.response;
      if (r.reason.startsWith(TRANSPORT_PREFIX)) throw new TypeError(r.reason);
      throw new Error(`mission_fetch_refused: ${r.reason}`);
    }) as typeof fetch,
  };
}
