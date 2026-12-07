import type { BacklogItem, MissionActor, MissionState, MissionStore } from '@ethosagent/types';
import { isOwnerActor } from './actor';

// The two backlog moves an owner question makes, split out of `state-machine.ts` (size gate). They
// are called only by `MissionStateMachine.parkBacklogForQuestion` and `.settleParkedBacklog`, which
// stay the one public door (single-owner.test.ts keeps the mission-row writer there).

type MovesStore = Pick<MissionStore, 'atomic' | 'getMission' | 'listBacklog' | 'setBacklogState'>;

const TERMINAL: readonly MissionState[] = ['stopped', 'ended'];

/** `adopted` or `in_goal` to `parked` for ONE item of a live mission; null otherwise. */
export function parkItem(store: MovesStore, missionId: string, itemId: string): BacklogItem | null {
  return store.atomic(() => {
    const st = store.listBacklog(missionId).find((i) => i.id === itemId)?.state;
    const live = !TERMINAL.includes(store.getMission(missionId)?.state ?? 'ended');
    return live && (st === 'adopted' || st === 'in_goal')
      ? store.setBacklogState(itemId, 'parked')
      : null;
  });
}

/** `parked` to `adopted` or `failed`, for an owner or `mission:auto` only; null when not parked. */
export function settleParkedItem(
  store: MovesStore,
  missionId: string,
  itemId: string,
  to: Extract<BacklogItem['state'], 'adopted' | 'failed'>,
  actor: MissionActor,
): BacklogItem | null {
  if (actor !== 'mission:auto' && !isOwnerActor({ id: actor })) {
    throw new Error('owner_required: only an owner or mission:auto can settle a parked item');
  }
  return store.atomic(() => {
    const item = store.listBacklog(missionId).find((i) => i.id === itemId);
    return item?.state === 'parked' ? store.setBacklogState(itemId, to) : null;
  });
}
