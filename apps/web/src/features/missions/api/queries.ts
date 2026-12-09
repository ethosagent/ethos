import { useQuery } from '@tanstack/react-query';
import { rpc } from '../../../rpc';
import { missionsKeys } from './keys';

export function useMissionList() {
  return useQuery({ queryKey: missionsKeys.list(), queryFn: () => rpc.missions.list({}) });
}

export function useMissionDetail(id: string) {
  return useQuery({
    queryKey: missionsKeys.detail(id),
    queryFn: () => rpc.missions.get({ id }),
  });
}

export function useMissionTimeline(id: string) {
  return useQuery({
    queryKey: missionsKeys.timeline(id),
    queryFn: () => rpc.missions.timeline({ id, limit: 200 }),
  });
}

/** The open questions of one mission (`missions.questions`); refetched so a card answer shows up. */
export function useMissionQuestions(id: string) {
  return useQuery({
    queryKey: missionsKeys.questions(id),
    queryFn: () => rpc.missions.questions({ id }),
    refetchInterval: MISSION_REPORTS_REFETCH_MS,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function useMissionsSettings() {
  return useQuery({
    queryKey: missionsKeys.settings(),
    queryFn: () => rpc.missions.settings(),
    // A non-owner refusal is final, not transient: retrying only delays hiding the section.
    retry: false,
  });
}

/** How often chat looks for new local reports. */
export const MISSION_REPORTS_REFETCH_MS = 30_000;

/**
 * The reports a personality left for the owner on the `local` channel (`missions.reports`). Polled
 * and refetched on focus; never written to the chat reducer or a session. A non-owner refusal is
 * final, so no retry.
 */
export function useMissionReports(personalityId: string) {
  return useQuery({
    queryKey: missionsKeys.reports(personalityId),
    queryFn: () => rpc.missions.reports({ personalityId }),
    refetchInterval: MISSION_REPORTS_REFETCH_MS,
    refetchOnWindowFocus: true,
    retry: false,
  });
}
