import type { VerifierSpecWire } from '@ethosagent/web-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { rpc } from '../../../rpc';
import { goalsKeys } from './keys';
import { surfaceError } from './mutations';

/** The drafted checks of a goal, their tier, strengths and up-front warnings. */
export function useGoalChecks(id: string, enabled: boolean) {
  return useQuery({
    queryKey: [...goalsKeys.detail(id), 'checks'],
    queryFn: () => rpc.goals.checks.get({ id }),
    enabled: enabled && id.length > 0,
    // An older server (or a verifier-less one) answers every goal with a refusal; do not ask four times.
    retry: false,
  });
}

function useChecksMutation<V, R>(title: string, run: (v: V) => Promise<R>) {
  const queryClient = useQueryClient();
  const { notification } = AntApp.useApp();
  return useMutation({
    mutationFn: run,
    // A refused approval (409 stale, 403, 422) leaves the card as is; refetch so the person sees the newer draft.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: goalsKeys.all() }),
    onError: (err) => surfaceError(notification, title, err),
  });
}

export function useApproveChecks(id: string) {
  return useChecksMutation(
    'Approval failed',
    (v: { rev: number; draftSha256: string; acknowledgeWeak: boolean }) =>
      rpc.goals.checks.approve({ id, ...v }),
  );
}

export function useEditChecks(id: string) {
  return useChecksMutation('Edit failed', (spec: VerifierSpecWire) =>
    rpc.goals.checks.edit({ id, spec }),
  );
}

export function useRejectChecks(id: string) {
  return useChecksMutation('Reject failed', (v: { runUnverified: boolean; reason: string }) =>
    rpc.goals.checks.reject({ id, reason: v.reason, runUnverified: v.runUnverified }),
  );
}

/** "Draft checks" (D13): the web twin of `ethos goals checks draft <id>`; a refusal comes back as `{ ok: false, reason }`. */
export function useDraftChecks(id: string) {
  return useChecksMutation('Draft checks failed', () => rpc.goals.checks.draft({ id }));
}

/** Why a `needs_review` goal is parked, its verdict and evidence. Opening it records `review_started` once, server-side. */
export function useGoalReview(id: string, enabled: boolean) {
  return useQuery({
    queryKey: [...goalsKeys.detail(id), 'review'],
    queryFn: () => rpc.goals.review.get({ id }),
    enabled: enabled && id.length > 0,
  });
}

export function useDecideReview(id: string) {
  return useChecksMutation(
    'Decision failed',
    (v: { kind: 'accept' | 'reject' | 'retry'; note: string }) =>
      rpc.goals.review.decide({ id, kind: v.kind, note: v.note }),
  );
}

/** "Not actually done": the false-done signal on a completed goal (`goals.reopen`, once per goal). */
export function useReopenGoal(id: string) {
  return useChecksMutation('Reopen failed', (reason: string) => rpc.goals.reopen({ id, reason }));
}

/** What the verifier has in force right now (docker, disk cap, judge panel); read-only. */
export function useVerifierStatus() {
  return useQuery({
    queryKey: [...goalsKeys.all(), 'verifier-status'],
    queryFn: () => rpc.goals.verifierStatus(),
    // A server without a goal store answers with a refusal; do not ask four times.
    retry: false,
  });
}

/** `ethos goals evidence prune` for the web: a dry-run preview, then the real run. */
export function usePruneEvidence() {
  const queryClient = useQueryClient();
  const { notification } = AntApp.useApp();
  return useMutation({
    mutationFn: (v: { olderThanDays: number; dryRun: boolean }) => rpc.goals.evidence.prune(v),
    onSuccess: (_out, v) => {
      if (!v.dryRun) void queryClient.invalidateQueries({ queryKey: goalsKeys.all() });
    },
    onError: (err) => surfaceError(notification, 'Prune failed', err),
  });
}
