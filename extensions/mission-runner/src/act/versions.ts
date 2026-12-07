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
  questions: Pick<MissionDecisionService, 'ask' | 'takeApproval' | 'answerOf' | 'closeOpenIfYolo'>;
  /** Read per call, so turning `missions.allowYolo` off takes effect on the next tick. */
  constitution: () => Promise<Constitution>;
  /** One write transaction on the handle the audit appends to; absent, `fn` just runs. */
  atomic?: <T>(fn: () => T) => T;
}

export interface AdvanceResult {
  /** The version id locked this call. */
  locked?: string;
  /** The version id the owner was asked about this call. */
  asked?: string;
}

/** What a lock freezes: the version id and its done-when, and the hash the owner is asked to approve. */
function specOf(v: MissionVersion): { specJson: string; specSha256: string } {
  const specJson = canonicalJson({ version: v.versionId, done_when: v.doneWhenMd });
  return { specJson, specSha256: sha256(specJson) };
}

/**
 * The question key of one version sign-off. The hash covers the version id AND its spec, so two
 * long ids that clip alike never share a key, and a changed done-when is a new question.
 */
export const versionKey = (versionId: string, specSha256: string): string =>
  `version:${versionId.slice(0, 24)}:${sha256(`${versionId}\n${specSha256}`).slice(0, 16)}`;

/**
 * Version progression (plan D9), the minimal part Task 2.6a needs. The current version is the
 * lowest-ordinal one not `achieved` or `parked` (`scopeOpen` reads the same rule). `advance`, run by
 * `MissionRunner.tick` before the Act bridge:
 * - closes the open questions of a mission that is now in YOLO (`closeOpenIfYolo`);
 * - makes sure a row exists for every version the charter names (idempotent);
 * - leaves the FIRST version alone: its sign-off is the owner's, at activation;
 * - when the current version is not the first and is still `draft` or `scoped` (the one before it is
 *   `achieved`), locks it: under YOLO (mission mode AND `missions.allowYolo`) at once, as `mission:auto`,
 *   with an FYI the owner may override (once: the FYI is written once per spec, not every tick; an
 *   override to "Not yet" un-locks a version that has not started, `MissionDecisionService.decide`);
 *   in standard mode it asks ONE question per version spec (`MissionDecisionService.ask`, key
 *   `versionKey`) and locks only after an approving answer. A declined or skipped question is not
 *   asked again.
 * - the question carries the spec hash (`spec_sha256`) and its full text; the lock happens only if the
 *   version's spec still hashes to the asked one, in the SAME transaction that records the approval
 *   as used, so a failed lock never strands an approval. A text too long for a card is approved on
 *   the web page or in the CLI only. Pinned by `__tests__/questions-binding.test.ts`.
 * Locking is `lockVersionSpec` (spec = canonical JSON of the version id and its done-when) plus the
 * `locked` state and a `version_locked` event. `markStarted` moves a locked version to `in_progress`
 * once one of its items has a goal.
 *
 * Not built here, and said plainly: nothing marks a version `achieved` (the milestone validators are
 * Task 3.x), the pre-mortem (`premortem_unmapped`) is not required before a lock, and the level-4 "24
 * hours of silence is consent" clock is only the sentence (`renderClockSentence`); L4 is unavailable
 * (`MAX_AVAILABLE_LEVEL`). The version row is written once from the charter (`#ensureRows`), so an
 * edited charter done-when does not reach an existing row. Pinned by `mission-yolo-never-waits.test.ts`.
 */
export class MissionVersions {
  readonly #deps: MissionVersionsDeps;

  constructor(deps: MissionVersionsDeps) {
    this.#deps = deps;
  }

  async advance(mission: Mission, charter: MissionCharter): Promise<AdvanceResult> {
    const { store, questions } = this.#deps;
    await questions.closeOpenIfYolo(mission.id);
    this.#ensureRows(mission, charter);
    const versions = [...store.listVersions(mission.id)].sort((a, b) => a.ordinal - b.ordinal);
    const current = versions.find((v) => v.state !== 'achieved' && v.state !== 'parked');
    if (current === undefined || current === versions[0]) return {};
    if (current.state !== 'draft' && current.state !== 'scoped') return {};
    const spec = specOf(current);
    const key = versionKey(current.versionId, spec.specSha256);
    const yolo = yoloActive(mission.mode, await this.#deps.constitution());
    const ask = () =>
      questions.ask({
        missionId: mission.id,
        text: `Start ${current.title}? Done when: ${current.doneWhenMd}\nSpec sha: ${spec.specSha256.slice(0, 12)}`,
        options: [{ label: 'Start it', approve: true }, { label: 'Not yet' }],
        recommended: 0,
        key,
        version: { id: current.versionId, specSha256: spec.specSha256 },
      });
    if (yolo) {
      let state = questions.answerOf(mission.id, key);
      if (state === 'none') {
        if ((await ask()).kind !== 'fyi') return {};
        state = 'decided';
      }
      // The FYI is written once; a lock that did not happen is retried from it, not re-announced.
      if (state !== 'decided' && state !== 'approved') return {};
      return this.#lock(mission, current, 'mission:auto') ? { locked: current.versionId } : {};
    }
    const answer = questions.answerOf(mission.id, key);
    if (answer === 'approved') {
      const claim = { specSha256: spec.specSha256 };
      return this.#lock(mission, current, missionActor(mission.id), () =>
        questions.takeApproval(mission.id, key, claim),
      )
        ? { locked: current.versionId }
        : {};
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

  /**
   * The approval's use and the lock, in ONE transaction: if the lock throws, the approval is not
   * spent. The version row is read again inside it, so a spec that changed since the question was
   * asked does not lock (the approval's `spec_sha256` no longer matches). False: nothing locked.
   */
  #lock(
    mission: Mission,
    asked: MissionVersion,
    actor: MissionActor,
    useApproval?: () => boolean,
  ): boolean {
    const { store, audit } = this.#deps;
    const run = this.#deps.atomic ?? (<T>(fn: () => T): T => fn());
    return run(() => {
      const fresh = store.listVersions(mission.id).find((v) => v.versionId === asked.versionId);
      if (fresh === undefined || (fresh.state !== 'draft' && fresh.state !== 'scoped'))
        return false;
      const spec = specOf(fresh);
      if (spec.specSha256 !== specOf(asked).specSha256) return false;
      if (useApproval !== undefined && !useApproval()) return false;
      store.lockVersionSpec(mission.id, fresh.versionId, spec);
      store.setVersionState(mission.id, fresh.versionId, 'locked');
      audit.append({
        missionId: mission.id,
        kind: 'version_locked',
        actor,
        refStore: 'missions',
        refId: fresh.versionId,
        payload: { version_id: fresh.versionId, spec_sha256: spec.specSha256 },
      });
      return true;
    });
  }
}
