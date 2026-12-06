import type { BacklogItem, Constitution } from '@ethosagent/types';
import type { MissionGoalPort } from '../act/bridge';
import { MissionRunner } from '../runner';
import { charterDoc, makeService, OPEN_CONSTITUTION, OWNER, yamlOf } from './fixtures';

export const l0Yaml = (id = 'm1') => yamlOf(charterDoc({ id, level: 0 }));

/** A runner over the in-memory store, with a spy goal port and a flat cost estimate. */
export function runnerSetup() {
  const made = makeService();
  let constitution: Constitution = OPEN_CONSTITUTION;
  const goalCalls: unknown[] = [];
  const goals: MissionGoalPort = {
    create: async (input) => {
      goalCalls.push(input);
      return { id: 'g1' };
    },
  };
  const runner = new MissionRunner({
    store: made.store,
    audit: made.audit,
    charters: made.service,
    constitution: async () => constitution,
    goals,
    estimateUsd: () => 1.5,
  });
  return {
    ...made,
    runner,
    goalCalls,
    setConstitution: (c: Constitution) => {
      constitution = c;
      made.setConstitution(c);
    },
    /** Saves a charter as the owner and marks the mission active. */
    async activate(yaml: string, id: string) {
      const r = await made.service.save({ yaml, actor: OWNER });
      if (!r.ok) throw new Error(r.message);
      made.store.updateMission(id, { state: 'active' });
    },
    addAdopted(missionId: string, id: string, title: string): BacklogItem {
      const item: BacklogItem = {
        id,
        missionId,
        versionId: null,
        milestoneId: null,
        sourceKind: 'brief',
        sourceRef: null,
        title,
        bodyMd: '',
        kind: 'code',
        rank: 1,
        state: 'adopted',
        decisionEventId: null,
        goalId: null,
        createdAt: 't',
        updatedAt: 't',
      };
      made.store.backlog.push(item);
      return item;
    },
  };
}
