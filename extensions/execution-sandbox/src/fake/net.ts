// The fake's network (plan 08 Task 4.3): a `curl [-sS] [-H 'K: V'] <url>` builtin, present only on
// a fake built with `credentialProxy` or `upstream`. It never opens a socket. A host the box's
// egress plan does not allow fails like a refused connection (exit 7). For an allowed host the
// box's bound credential-proxy rules add their headers OUTSIDE the box (the rules live on the
// provider's box record, never in the box's env or files), the optional `upstream` hook sees the
// request, and the "server" answers like an echo endpoint: the request headers as JSON.

import type { CredentialProxyRule, EgressPlan } from '@ethosagent/types';
import { proxyHostsAllowed } from '../credential-proxy';

export interface FakeUpstreamRequest {
  host: string;
  path: string;
  headers: Record<string, string>;
}

export interface FakeNet {
  egress: EgressPlan;
  rules: readonly CredentialProxyRule[];
  /** Negative control only: apply every rule to every allowed host. */
  ignoreHosts?: boolean;
  upstream?: (req: FakeUpstreamRequest) => void;
}

export function runCurl(
  args: readonly string[],
  net: FakeNet,
): { stdout: string; stderr: string; code: number } {
  const headers: Record<string, string> = {};
  let url: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '-H') {
      const h = args[++i] ?? '';
      const colon = h.indexOf(':');
      if (colon > 0) headers[h.slice(0, colon).trim().toLowerCase()] = h.slice(colon + 1).trim();
    } else if (!a.startsWith('-')) url = a;
  }
  if (url === undefined) return { stdout: '', stderr: 'curl: no URL specified\n', code: 2 };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { stdout: '', stderr: `curl: (3) URL rejected: ${url}\n`, code: 3 };
  }
  const host = parsed.hostname.toLowerCase();
  if (proxyHostsAllowed(net.egress, [host]) !== undefined) {
    return { stdout: '', stderr: `curl: (7) Failed to connect to ${host}\n`, code: 7 };
  }
  for (const rule of net.rules) {
    if (net.ignoreHosts || rule.hosts.includes(host))
      headers[rule.header.toLowerCase()] = rule.value;
  }
  net.upstream?.({ host, path: parsed.pathname, headers: { ...headers } });
  return { stdout: `${JSON.stringify({ host, headers })}\n`, stderr: '', code: 0 };
}
