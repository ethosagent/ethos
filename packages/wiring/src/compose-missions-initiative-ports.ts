// The initiative-side ports of the missions runtime: the briefs the act side adopts and the ideas Think reads,
// both limited to the initiatives linked to the mission AND owned by its personality. Split out of
// `compose-missions.ts` for size; behaviour unchanged.
import type { MissionBriefAdoptPort, MissionIdeaPort } from '@ethosagent/mission-runner';
import type { MissionStoreNoUpdate } from '@ethosagent/types';
import { findingToIdea } from './compose-missions-ideas';
import type { ComposeMissionsDeps } from './compose-missions-types';
import { decideInitiative } from './initiative-decide';

export interface InitiativePortsDeps {
  initiatives: ComposeMissionsDeps['initiatives'];
  /** Reads the (lazily opened) mission view. */
  view(): Pick<MissionStoreNoUpdate, 'getMission'>;
}

export interface InitiativePorts {
  briefs: MissionBriefAdoptPort;
  ideas: MissionIdeaPort;
  ownLinkedInitiatives(missionId: string): string[];
  /** Set by the act run after `initiatives.ready()`: until then the act side reads no briefs and opens no ledger. */
  setBriefsReady(ready: boolean): void;
}

export function createInitiativePorts(d: InitiativePortsDeps): InitiativePorts {
  const { initiatives } = d;
  /**
   * The linked initiatives that belong to the mission's personality. A link to another
   * personality's initiative (written before `reconcile` refused it, or by hand) carries nothing
   * into Think. Pinned by `compose-missions-links.test.ts`, "an existing cross-personality link carries
   * no ideas and no briefs into Think".
   */
  const ownLinkedInitiatives = (missionId: string): string[] => {
    const personalityId = d.view().getMission(missionId)?.personalityId;
    return initiatives.missionLinks
      .linkedTo(missionId)
      .filter((id) => initiatives.store.getInitiative(id)?.personalityId === personalityId);
  };
  let briefsReady = false;
  const briefs: MissionBriefAdoptPort = {
    listBriefsForMission: (missionId) => {
      if (!briefsReady) return [];
      const own = new Set(ownLinkedInitiatives(missionId));
      return initiatives.store.listBriefsForMission(missionId).flatMap((b) => {
        const exploration = initiatives.store.getExploration(b.explorationId);
        return exploration !== null && own.has(exploration.initiativeId)
          ? [{ ...b, decidable: exploration.state === 'briefed' }]
          : [];
      });
    },
    // The bridge records only `adopt` and `park`; `dig_deeper` needs the initiative file and is the owner's.
    decide: (decision, ctx) =>
      decideInitiative(
        {
          store: initiatives.store,
          file: async () => null,
          digDeeper: () => {
            throw new Error('dig_deeper_owner_only');
          },
        },
        decision,
        ctx,
      ),
  };
  /**
   * Think's ideas for a mission: each finding of the initiatives linked to it, keyed by finding id.
   * Only called after `initiatives.ready()` (the runner's `think.available`), so it never opens the ledger.
   */
  const ideas: MissionIdeaPort = {
    ideasForMission: (missionId) =>
      ownLinkedInitiatives(missionId).flatMap((initiativeId) =>
        (initiatives.store.get(initiativeId)?.findings ?? []).map(findingToIdea),
      ),
  };
  return {
    briefs,
    ideas,
    ownLinkedInitiatives,
    setBriefsReady: (ready) => {
      briefsReady = ready;
    },
  };
}
