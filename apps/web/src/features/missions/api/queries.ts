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

export function useMissionsSettings() {
  return useQuery({
    queryKey: missionsKeys.settings(),
    queryFn: () => rpc.missions.settings(),
    // A non-owner refusal is final, not transient: retrying only delays hiding the section.
    retry: false,
  });
}
