// Query key + the read for Settings › Execution
// (plan/phases/remote-execution-routing.md §6, T7). Same shape as
// `backup.ts` / `backup-queries.ts`.

import { canonicalPluginId } from '@ethosagent/types';
import type { PluginInfo } from '@ethosagent/web-contracts';
import { useQuery } from '@tanstack/react-query';
import { rpc } from '../../../rpc';
import { pluginKeys } from '../../plugins/api/keys';

export const executionKeys = {
  all: () => ['execution'] as const,
  probeSsh: () => [...executionKeys.all(), 'probe-ssh'] as const,
  sandboxProviders: () => [...executionKeys.all(), 'sandbox-providers'] as const,
  health: (personalityId: string) => [...executionKeys.all(), 'health', personalityId] as const,
};

/**
 * The ssh probe. A QUERY, not a mutation, for one reason: the header IS the
 * probe result, so the pane has an answer to show the moment it opens rather
 * than an idle sixth state that says nothing. `Test connection` is `refetch()`.
 *
 * Nothing is cached on either side of the wire. `staleTime: 0` +
 * `refetchOnMount: 'always'` here, and the service calls the backend's
 * uncached `probe()` there — a reachability answer from a minute ago is
 * exactly what the operator pressed the button to get past.
 */
export function useSshProbe() {
  return useQuery({
    queryKey: executionKeys.probeSsh(),
    queryFn: () => rpc.execution.probeSsh(),
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
    // An ssh connection is not a background activity. It runs when the pane
    // opens and when the operator asks, never on a window focus.
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/**
 * The sandbox providers Settings can offer, with their declared capabilities
 * (`execution.sandboxProviders`). Availability can change while the page is open (a key was just
 * saved), so it refetches on mount rather than caching for the session.
 */
export function useSandboxProviders() {
  return useQuery({
    queryKey: executionKeys.sandboxProviders(),
    queryFn: () => rpc.execution.sandboxProviders(),
    refetchOnMount: 'always',
  });
}

/** Installed plugin ids, for the trusted-plugins picker (same query as the Plugins page). */
/**
 * The trust pickers' options: each installed plugin's canonical id, the one its providers and
 * backends register under (plan 08 FIX A, `canonicalId` from PluginsService.list), never the raw
 * disk id. An older server without `canonicalId` falls back to canonicalising `id`.
 */
export function installedPluginIds(d: { plugins: readonly PluginInfo[] }): string[] {
  const ids = d.plugins.map((p) => p.canonicalId ?? canonicalPluginId(p.id));
  return [...new Set(ids.filter((id) => id !== ''))];
}

export function useInstalledPluginIds() {
  return useQuery({
    queryKey: pluginKeys.list(),
    queryFn: () => rpc.plugins.list(),
    select: installedPluginIds,
  });
}

/**
 * The failing runtime checks of one personality (`execution.health`, plan actionable-failures
 * §4.9) behind the chat health strip. Keyed by personality, so a switch refetches. Each call runs
 * `docker info` and `docker image inspect` on the host, so it is not polled: it runs on mount (the
 * chat page remounts per personality), on window focus (coming back from a terminal where the
 * operator just ran the copied `docker pull`), and no more than once per `staleTime`. A failed
 * probe is no strip, never a retry loop.
 */
export function useRuntimeHealth(personalityId: string) {
  return useQuery({
    queryKey: executionKeys.health(personalityId),
    queryFn: () => rpc.execution.health({ personalityId }),
    staleTime: 10_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

/** Tools that run a command on the runtime the strip describes. */
const EXEC_TOOL = /^(terminal|run_code|run_tests|lint|process_.+)$/;

/**
 * Whether a chat event says the runtime may have changed, so the strip refetches now instead of at
 * the next focus: `apply_remedy` finished (the Fix just ran, ok or not), or an exec tool failed
 * (the cause may be the thing the strip reports). Structural, so the SSE event type stays Zod's.
 */
export function isRuntimeHealthSignal(e: {
  type: string;
  toolName?: string;
  ok?: boolean;
}): boolean {
  if (e.type !== 'tool_end' || e.toolName === undefined) return false;
  if (e.toolName === 'apply_remedy') return true;
  return e.ok === false && EXEC_TOOL.test(e.toolName);
}
