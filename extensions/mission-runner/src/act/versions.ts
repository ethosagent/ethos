import type {
  Constitution,
  Mission,
  MissionActor,
  MissionCharter,
  MissionStoreNoUpdate,
  MissionVersion,
} from '@ethosagent/types';
import { missionActor } from '../actor';
import { canonicalJson } from '../charter';
import { sha256 } from '../sha256';
import type { MissionAudit } from '../tell/audit';
import type { MissionDecisionService } from '../tell/questions';
import { yoloActive } from '../yolo-active';
import type { ActBridgeResult } from './bridge';

export interface MissionVersionsDeps {
  store: Pick<
    MissionStoreNoUpdate,
    'listVersions' | 'insertVersion' | 'lockVersionSpec' | 'setVersionState' | 'listBacklog'
  >;
  audit: Pick<MissionAudit, 'append'>;
  questions: Pick<MissionDecisionService, 'ask' | 'takeApproval' | 'answerOf'>;
  /** Read per call, so turning `missions.allowYolo` off takes effect on the next tick. */
  constitution: () => Promise<Constitution>;
}

export interface AdvanceResult {
  /** The version id locked this call. */
  locked?: string;
  /** The version id the owner was asked about this call. */
  asked?: string;
}

/**
 * Version progression (plan D9), the minimal part Task 2.6a needs. The current version is the
 * lowest-ordinal one not `achieved` or `parked` (`scopeOpen` reads the same rule). `advance`, run by
 * `MissionRunner.tick` before the Act bridge:
 * - makes sure a row exists for every version the charter names (idempotent);
 * - leaves the FIRST version alone: its sign-off is the owner's, at activation;
 * - when the current version is not the first and is still `draft` or `scoped` (the one before it is
 *   `achieved`), locks it: under YOLO (mission mode AND `missions.allowYolo`) at once, as `mission:auto`,
 *   with an FYI the owner may override; in standard mode it asks ONE question per version
 *   (`MissionDecisionService.ask`, key `version:<id>`) and locks only after an approving answer.
 *   A declined or skipped question is not asked again.
 * Locking is `lockVersionSpec` (spec = canonical JSON of the version id and its done-when) plus the
 * `locked` state and a `version_locked` event. `markStarted` moves a locked version to `in_progress`
 * once one of its items has a goal.
 *
 * Not built here, and said plainly: nothing marks a version `achieved` (the milestone validators are
 * Task 3.x), the pre-mortem (`premortem_unmapped`) is not required before a lock, and the level-4 "24
 * hours of silence is consent" clock is only the sentence (`renderClockSentence`); L4 is unavailable
 * (`MAX_AVAILABLE_LEVEL`). Pinned by `mission-yolo-never-waits.test.ts`.
 */
export class MissionVersions {
  readonly #deps: MissionVersionsDeps;

  constructor(deps: MissionVersionsDeps) {
    this.#deps = deps;
  }

  async advance(mission: Mission, charter: MissionCharter): Promise<AdvanceResult> {
    const { store, questions } = this.#deps;
    this.#ensureRows(mission, charter);
    const versions = [...store.listVersions(mission.id)].sort((a, b) => a.ordinal - b.ordinal);
    const current = versions.find((v) => v.state !== 'achieved' && v.state !== 'parked');
    if (current === undefined || current === versions[0]) return {};
    if (current.state !== 'draft' && current.state !== 'scoped') return {};
    const key = `version:${current.versionId}`;
    const yolo = yoloActive(mission.mode, await this.#deps.constitution());
    const ask = () =>
      questions.ask({
        missionId: mission.id,
        text: `Start ${current.title}? Done when: ${current.doneWhenMd}`,
        options: [{ label: 'Start it', approve: true }, { label: 'Not yet' }],
        recommended: 0,
        key,
      });
    if (yolo) {
      const res = await ask();
      if (res.kind !== 'fyi') return {};
      this.#lock(mission, current, 'mission:auto');
      return { locked: current.versionId };
    }
    const answer = questions.answerOf(mission.id, key);
    if (answer === 'approved' && questions.takeApproval(mission.id, key)) {
      this.#lock(mission, current, missionActor(mission.id));
      return { locked: current.versionId };
    }
    if (answer !== 'none') return {};
    const res = await ask();
    return res.kind === 'asked' && res.created ? { asked: current.versionId } : {};
  }

  /** A locked version whose first item now has a goal becomes `in_progress`. */
  markStarted(mission: Mission, result: Pick<ActBridgeResult, 'goals'>): void {
    if (result.goals.length === 0) return;
    const { store } = this.#deps;
    const started = new Set(
      store
        .listBacklog(mission.id)
        .filter((i) => result.goals.some((g) => g.itemId === i.id))
        .map((i) => i.versionId),
    );
    for (const v of store.listVersions(mission.id)) {
      if (v.state === 'locked' && started.has(v.versionId)) {
        store.setVersionState(mission.id, v.versionId, 'in_progress');
      }
    }
  }

  #ensureRows(mission: Mission, charter: MissionCharter): void {
    const { store } = this.#deps;
    const have = new Set(store.listVersions(mission.id).map((v) => v.versionId));
    charter.versions.forEach((v, ordinal) => {
      if (have.has(v.id)) return;
      try {
        store.insertVersion({
          missionId: mission.id,
          versionId: v.id,
          ordinal,
          title: v.id,
          doneWhenMd: v.done_when,
        });
      } catch {
        // Another host inserted the same version first: the primary key refused the second.
      }
    });
  }

  #lock(mission: Mission, version: MissionVersion, actor: MissionActor): void {
    const { store, audit } = this.#deps;
    const specJson = canonicalJson({ version: version.versionId, done_when: version.doneWhenMd });
    const specSha256 = sha256(specJson);
    store.lockVersionSpec(mission.id, version.versionId, { specJson, specSha256 });
    store.setVersionState(mission.id, version.versionId, 'locked');
    audit.append({
      missionId: mission.id,
      kind: 'version_locked',
      actor,
      refStore: 'missions',
      refId: version.versionId,
      payload: { version_id: version.versionId, spec_sha256: specSha256 },
    });
  }
}
