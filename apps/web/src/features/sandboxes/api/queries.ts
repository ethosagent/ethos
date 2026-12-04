import { useQuery } from '@tanstack/react-query';
import { rpc } from '../../../rpc';
import { sandboxesKeys } from './keys';

/** `ethos sandbox ls --json`'s doc, plus `live: false` when the server borrowed no runtime. */
export function useSandboxesList() {
  return useQuery({
    queryKey: sandboxesKeys.list(),
    queryFn: () => rpc.sandboxes.list(),
    refetchInterval: 15_000,
  });
}

/**
 * `ethos sandbox show <key> --json`, or the refusal (`not-found`, `provider-not-registered`).
 * Not polled: the page invalidates it when the activity feed delivers a lifecycle event.
 */
export function useSandbox(key: string, enabled = true) {
  return useQuery({
    queryKey: sandboxesKeys.detail(key),
    queryFn: () => rpc.sandboxes.get({ key }),
    enabled: enabled && key.length > 0,
  });
}

/** Whether a workspace exists for `key` (the goal page's Sandbox tab); read once, then stale-cached. */
export function useSandboxExists(key: string, enabled = true): boolean {
  const q = useQuery({
    queryKey: sandboxesKeys.detail(key),
    queryFn: () => rpc.sandboxes.get({ key }),
    enabled: enabled && key.length > 0,
    staleTime: 30_000,
  });
  return q.data?.ok === true;
}

/** The doctor sandbox section. */
export function useSandboxHealth() {
  return useQuery({
    queryKey: sandboxesKeys.health(),
    queryFn: () => rpc.sandboxes.health(),
    refetchInterval: 60_000,
  });
}
