import type { VerifierSpecWire } from '@ethosagent/web-contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { rpc } from '../../../rpc';
import { goalsKeys } from './keys';

export function surfaceError(
  notification: ReturnType<typeof AntApp.useApp>['notification'],
  title: string,
  err: unknown,
): void {
  notification.error({
    message: title,
    description: err instanceof Error ? err.message : String(err),
    placement: 'topRight',
  });
}

export function useGoalCreate() {
  const queryClient = useQueryClient();
  const { notification } = AntApp.useApp();
  return useMutation({
    mutationFn: (input: {
      personalityId: string;
      goalText: string;
      title?: string;
      acceptanceCriteria?: {
        checks?: Array<{ description: string; command?: string }>;
        rubric?: Array<{ description: string; weight: number }>;
        threshold?: number;
      };
      verify?: boolean;
      verifierSpec?: VerifierSpecWire;
      maxAttempts?: number;
      maxToolCallsPerTurn?: number;
      maxIdenticalToolCalls?: number;
      allowDangerousToolCalls?: boolean;
      maxRecoveryAttempts?: number;
      maxCostUsd?: number;
      deadline?: string;
    }) => rpc.goals.create(input),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: goalsKeys.all() }),
    onError: (err) => surfaceError(notification, 'Goal creation failed', err),
  });
}

export function useGoalCancel(id: string) {
  const queryClient = useQueryClient();
  const { notification } = AntApp.useApp();
  return useMutation({
    mutationFn: () => rpc.goals.cancel({ id }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: goalsKeys.all() }),
    onError: (err) => surfaceError(notification, 'Cancel failed', err),
  });
}

export function useGoalResume(id: string) {
  const queryClient = useQueryClient();
  const { notification } = AntApp.useApp();
  return useMutation({
    mutationFn: () => rpc.goals.resume({ id }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: goalsKeys.all() }),
    onError: (err) => surfaceError(notification, 'Resume failed', err),
  });
}

export function useGoalSteer(id: string) {
  const queryClient = useQueryClient();
  const { notification } = AntApp.useApp();
  return useMutation({
    mutationFn: (message: string) => rpc.goals.steer({ id, message }),
    onSuccess: () =>
      void queryClient.invalidateQueries({
        queryKey: goalsKeys.detail(id),
      }),
    onError: (err) => surfaceError(notification, 'Steer failed', err),
  });
}

/** Ask a running goal a question; the result carries the qid, or why it was refused. */
export function useGoalAsk(id: string) {
  const queryClient = useQueryClient();
  const { notification } = AntApp.useApp();
  return useMutation({
    mutationFn: (question: string) => rpc.goals.ask({ id, question }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: goalsKeys.detail(id) }),
    onError: (err) => surfaceError(notification, 'Ask failed', err),
  });
}
