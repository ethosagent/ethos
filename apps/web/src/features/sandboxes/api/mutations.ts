import { useMutation, useQueryClient } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { rpc } from '../../../rpc';
import { sandboxesKeys } from './keys';

function useSurfaceError() {
  const { notification } = AntApp.useApp();
  return (title: string, err: unknown) =>
    notification.error({
      message: title,
      description: err instanceof Error ? err.message : String(err),
      placement: 'topRight',
    });
}

/** `ethos sandbox hibernate <key>`; a refusal comes back as `{ ok: false, reason, message }`. */
export function useSandboxHibernate() {
  const queryClient = useQueryClient();
  const surface = useSurfaceError();
  return useMutation({
    mutationFn: (key: string) => rpc.sandboxes.hibernate({ key }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: sandboxesKeys.all() }),
    onError: (err) => surface('Hibernate failed', err),
  });
}

/** `ethos sandbox destroy <key> --yes [--force]`: `confirm` is always true here; the dialog asks. */
export function useSandboxDestroy() {
  const queryClient = useQueryClient();
  const surface = useSurfaceError();
  return useMutation({
    mutationFn: (input: { key: string; force: boolean }) =>
      rpc.sandboxes.destroy({ key: input.key, confirm: true, force: input.force }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: sandboxesKeys.all() }),
    onError: (err) => surface('Destroy failed', err),
  });
}

/** `ethos sandbox reap --dry-run`: plans only, no lifecycle call, so no confirm. */
export function useSandboxReapDryRun() {
  const surface = useSurfaceError();
  return useMutation({
    mutationFn: () => rpc.sandboxes.reapDryRun(),
    onError: (err) => surface('Dry-run reap failed', err),
  });
}

/** A read-only peek (ls/cat/tail/git). `wake` is sent only when the caller passes it. */
export function useSandboxInspect() {
  const surface = useSurfaceError();
  return useMutation({
    mutationFn: (input: Parameters<typeof rpc.sandboxes.inspect>[0]) =>
      rpc.sandboxes.inspect(input),
    onError: (err) => surface('Inspect failed', err),
  });
}
