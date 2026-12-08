import { useMutation, useQueryClient } from '@tanstack/react-query';
import { rpc } from '../../../rpc';
import { missionsKeys } from './keys';

/** Activate, pause, resume and stop: one call each, then every missions read is stale. */
export function useMissionControl() {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: missionsKeys.all() });
  return {
    activate: useMutation({
      mutationFn: (input: { id: string; expectedCharterSha256: string }) =>
        rpc.missions.activate(input),
      onSuccess: done,
    }),
    pause: useMutation({
      mutationFn: (input: { id: string; reason?: string }) => rpc.missions.pause(input),
      onSuccess: done,
    }),
    resume: useMutation({
      mutationFn: (input: { id: string }) => rpc.missions.resume(input),
      onSuccess: done,
    }),
    stop: useMutation({
      mutationFn: (input: { id: string; reason?: string }) => rpc.missions.stop(input),
      onSuccess: done,
    }),
  };
}

export function useCharterSave() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof rpc.missions.charterSave>[0]) =>
      rpc.missions.charterSave(input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: missionsKeys.all() }),
  });
}

/** "Check setup": saves nothing, so nothing is invalidated. */
export function usePreflight() {
  return useMutation({
    mutationFn: (charterYaml: string) => rpc.missions.preflight({ charterYaml }),
  });
}

export function useMissionsSettingsSave() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof rpc.missions.settingsSave>[0]) =>
      rpc.missions.settingsSave(input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: missionsKeys.all() }),
  });
}

/** Answer or skip one open question (`missions.answerQuestion`); every missions read is stale after. */
export function useAnswerQuestion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { questionId: string; option: number | 'skip' }) =>
      rpc.missions.answerQuestion(input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: missionsKeys.all() }),
  });
}

/** Undo one ledger action (`missions.undo`); every missions read is stale after, a refusal is a 409. */
export function useUndoAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { actionId: string }) => rpc.missions.undo(input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: missionsKeys.all() }),
  });
}

/** Redo one undone push or merge (`missions.redo`, owner session only); every missions read is stale after, a refusal is a 409. */
export function useRedoAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { actionId: string }) => rpc.missions.redo(input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: missionsKeys.all() }),
  });
}

/** Lift the circuit breaker's pause on one action class (`missions.resumeClass`); every missions read is stale after. */
export function useResumeClass() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; class: string }) => rpc.missions.resumeClass(input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: missionsKeys.all() }),
  });
}

/** Promote or demote one step (`missions.promote`, `missions.demote`). */
export function useMoveLevel() {
  const qc = useQueryClient();
  const done = () => void qc.invalidateQueries({ queryKey: missionsKeys.all() });
  return {
    promote: useMutation({
      mutationFn: (input: { id: string }) => rpc.missions.promote(input),
      onSuccess: done,
    }),
    demote: useMutation({
      mutationFn: (input: { id: string }) => rpc.missions.demote(input),
      onSuccess: done,
    }),
  };
}

/** Adopt or reject one proposed idea (`ethos missions idea`); every missions read is stale after. */
export function useIdeaDecide() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof rpc.missions.ideaDecide>[0]) =>
      rpc.missions.ideaDecide(input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: missionsKeys.all() }),
  });
}
