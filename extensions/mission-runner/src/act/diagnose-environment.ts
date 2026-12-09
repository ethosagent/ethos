import type { MissionCharter } from '@ethosagent/types';
import { localHostPort } from '../charter';

// Environment fixes within the grant (plan D2), as far as the mission can actually reach them. What exists:
// - `grant.network.allow` lists LOOPBACK `host:port` entries only (`localHostPort`, charter.ts), and only the
//   HOST-side `missionFetch` reads it (act/network.ts, `localExemption`): it is not the goal box's network.
// - The box's network is `workspace.network` (`none` | `open`, G-MSN-WSNET); loosening it is owner-only
//   (charter.ts, `workspace.network` is in the owner-only loosen list), and a running box keeps its network.
// - `grant.services` and `grant.deploy` name what a `service_create` / deploy action may touch (act/grant-gate.ts);
//   starting one is an action through the ledger, not something a diagnosis may do on its own.
// So no environment fix is something the mission may APPLY without widening a grant or acting for the owner: this
// module only DETECTS which case the failure is and writes the exact fix into the diagnosis, which still blocks
// (`diagnosis_blocked`). Pure. Pinned by `__tests__/diagnose-environment.test.ts`.

/** The host (and port) a network error names: `ENOTFOUND registry.npmjs.org`, `ECONNREFUSED 127.0.0.1:5432`. */
export function failedTarget(text: string): { host: string; port?: string } | undefined {
  const m =
    /(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|getaddrinfo \w+|could not resolve host:?)\s+\[?([A-Za-z0-9.-]+|[0-9a-f:]+)\]?(?::(\d{1,5}))?/i.exec(
      text,
    );
  if (m === null || m[1] === undefined) return undefined;
  return m[2] !== undefined ? { host: m[1], port: m[2] } : { host: m[1] };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * The exact fix for an `environment` diagnosis given the mission's charter, or `undefined` to keep the rule's fix.
 * Only the `network` rule is refined: a closed box, a loopback service the grant names but nothing ran, one the
 * grant does not name, or a public host the open box could not reach.
 */
export function environmentFix(
  d: { rule: string; excerpt: string },
  charter: Pick<MissionCharter, 'grant' | 'workspace'> | undefined,
): string | undefined {
  if (d.rule !== 'network' || charter === undefined) return undefined;
  const target = failedTarget(d.excerpt);
  const where = target === undefined ? 'the network' : target.host;
  if (charter.workspace?.network === 'none') {
    return `the goal box runs with \`workspace.network: none\`, so it could not reach ${where}. Only the owner can loosen it: set \`workspace.network: open\` in the mission file (the box takes it when it next starts), then Retry`;
  }
  if (target === undefined) return undefined;
  if (LOOPBACK.has(target.host.toLowerCase()) && target.port !== undefined) {
    const entry = `${target.host === '::1' ? 'localhost' : target.host}:${target.port}`;
    const allowed = localHostPort(entry) && (charter.grant.network?.allow ?? []).includes(entry);
    const compose = (charter.grant.deploy ?? []).find(
      (x) => 'local' in x && String(x.local.port) === target.port,
    );
    const named =
      compose !== undefined && 'local' in compose
        ? `the grant's local deploy \`${compose.local.compose}\` on port ${target.port}`
        : allowed
          ? `\`${entry}\` in \`grant.network.allow\``
          : undefined;
    return named !== undefined
      ? `nothing was listening on ${entry}, which the grant names (${named}): start that service on the host, then Retry`
      : `nothing was listening on ${entry}, and the grant does not name it: start the service the goal needs, or have the owner add \`${entry}\` to \`grant.network.allow\`, then Retry`;
  }
  return `the goal box (network open) could not reach ${target.host}: check the host's DNS and internet access, or whether ${target.host} is up, then Retry`;
}
