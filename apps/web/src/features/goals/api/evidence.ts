import type { GoalEventWire } from '@ethosagent/web-contracts';
import { useQuery } from '@tanstack/react-query';
import type { BlobState } from '../../../components/goals/EvidenceBlobPanel';
import { rpc } from '../../../rpc';
import { goalsKeys } from './keys';

/** Every evidence row of a goal. Opening a goal in review records `review_started` once, server-side. */
export function useGoalEvidence(id: string, enabled: boolean) {
  return useQuery({
    queryKey: [...goalsKeys.detail(id), 'evidence'],
    queryFn: () => rpc.goals.evidence.list({ id }),
    enabled: enabled && id.length > 0,
    retry: false,
  });
}

function httpStatusOf(err: unknown): number | null {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    return typeof err.status === 'number' ? err.status : null;
  }
  return null;
}

/** One evidence blob as the panel's state; `null` while none is open. A 410 means the bytes were purged. */
export function useEvidenceBlob(goalId: string, evidenceId: string | null): BlobState | null {
  const q = useQuery({
    queryKey: [...goalsKeys.detail(goalId), 'evidence', evidenceId],
    queryFn: () => rpc.goals.evidence.get({ id: goalId, evidenceId: evidenceId ?? '' }),
    enabled: evidenceId !== null,
    retry: false,
  });
  if (evidenceId === null) return null;
  if (q.isError) {
    return {
      status: 'error',
      httpStatus: httpStatusOf(q.error),
      message: q.error instanceof Error ? q.error.message : String(q.error),
    };
  }
  if (!q.data) return { status: 'loading' };
  return { status: 'ok', ...q.data };
}

/** A person already reopened this goal (P15: once per goal): a `review_decided` event of kind `reopen`. */
export function wasReopened(events: readonly GoalEventWire[]): boolean {
  return events.some((e) => e.eventType === 'review_decided' && e.payload.kind === 'reopen');
}
