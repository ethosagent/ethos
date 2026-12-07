import type {
  Constitution,
  Mission,
  MissionCharter,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';
import type { MissionDecisionService } from '../tell/questions';
import { yoloActive } from '../yolo-active';
import { buildMilestoneMessage, renderFindings } from './milestone-context';
import {
  type MilestoneEvidence,
  type MilestoneFinding,
  type MilestoneScope,
  parseScope,
  validateMilestone,
} from './milestone-validator';
import { clipText } from './text-limits';

export type { MilestoneEvidence, MilestoneFinding, MilestoneScope };

/** A milestone gets its first run and one retry with the findings. */
export const MAX_MILESTONE_ATTEMPTS = 2;
const MAX_SUMMARY_CHARS = 4000;

/** Starts the goals of one milestone from the message it is given. Bound by the composition root. */
export interface MilestoneGoalPort {
  start(input: {
    missionId: string;
    versionId: string;
    milestoneId: string;
    ordinal: number;
    /** 1 for the first run, 2 for the retry. */
    attempt: number;
    firstMessage: string;
  }): Promise<{ id: string }>;
}

/** Reads what a milestone's goals did: the files changed, whether its checks passed, a summary. */
export interface MilestoneEvidencePort {
  collect(input: {
    missionId: string;
    versionId: string;
    milestoneId: string;
    specSha256: string;
  }): Promise<MilestoneEvidence>;
}

export interface MissionMilestonesDeps {
  store: Pick<
    MissionStoreNoUpdate,
    | 'listVersions'
    | 'listMilestones'
    | 'insertMilestone'
    | 'setMilestoneState'
    | 'setMilestoneResult'
  >;
  audit: Pick<MissionAudit, 'append'>;
  questions: Pick<MissionDecisionService, 'ask' | 'answerOf'>;
  constitution: () => Promise<Constitution>;
  /** One write transaction on the handle the audit appends to; absent, `fn` just runs. */
  atomic?: <T>(fn: () => T) => T;
  charter: (missionId: string) => Promise<MissionCharter | null>;
  goals: MilestoneGoalPort;
  evidence: MilestoneEvidencePort;
}

export type StartMilestoneResult =
  | { ok: true; milestoneId: string; ordinal: number; goalId: string }
  | {
      ok: false;
      code:
        | 'version_not_locked'
        | 'none'
        | 'done'
        | 'busy'
        | 'blocked'
        | 'bad_scope'
        | 'no_charter';
    };

export type ValidateMilestoneResult =
  | { outcome: 'passed' | 'retried' | 'parked' }
  | { outcome: 'not_validatable' };

const askKey = (milestoneId: string): string => `milestone:${milestoneId}`;

/**
 * Milestones inside a locked version (plan D9, Task 4.3).
 *
 * - `start` is the gate: it takes no milestone id and can only start the lowest-ordinal milestone
 *   that has not passed, and only while it is `pending` and the version spec is locked. Milestone
 *   N+1 therefore gets no goals while N is running, validating, failed or parked.
 *   Pinned by `__tests__/milestone-gate.test.ts`.
 * - Its first message is `buildMilestoneMessage`: the charter, the locked spec and the last passed
 *   summary only (`__tests__/milestone-fresh-context.test.ts`).
 * - `validate` passes a milestone only through `validateMilestone`: checks passed and no touched file
 *   outside its scope (`__tests__/milestone-scope.test.ts`). The first failure retries once with the
 *   findings; the second parks the milestone and tells the owner through `MissionDecisionService.ask`
 *   (a question in standard mode, an FYI under YOLO). The mission and its other items carry on.
 * - `reopen` puts a parked milestone back to `pending` once the owner answered "Try it again".
 *
 * Limitations: no production caller binds `MilestoneGoalPort` and `MilestoneEvidencePort` yet
 * (nothing in `packages/wiring` constructs this class), so no live mission runs milestones. A crash
 * between a state write and `goals.start` leaves a `running` milestone with no goal.
 */
export class MissionMilestones {
  readonly #deps: MissionMilestonesDeps;

  constructor(deps: MissionMilestonesDeps) {
    this.#deps = deps;
  }

  /** Writes a version's milestones, once: a version that has any is left alone. */
  plan(missionId: string, versionId: string, scopes: readonly MilestoneScope[]): void {
    this.#run(() => {
      if (this.#deps.store.listMilestones(missionId, versionId).length > 0) return;
      scopes.forEach((scope, ordinal) => {
        this.#deps.store.insertMilestone({
          id: `${missionId}:${versionId}:ms${ordinal}`,
          missionId,
          versionId,
          ordinal,
          scopeJson: JSON.stringify(scope),
        });
      });
    });
  }

  async start(mission: Mission, versionId: string): Promise<StartMilestoneResult> {
    const { store } = this.#deps;
    const version = store.listVersions(mission.id).find((v) => v.versionId === versionId);
    if (
      version?.specJson == null ||
      version.specSha256 === null ||
      (version.state !== 'locked' && version.state !== 'in_progress')
    ) {
      return { ok: false, code: 'version_not_locked' };
    }
    const list = store.listMilestones(mission.id, versionId);
    if (list.length === 0) return { ok: false, code: 'none' };
    const next = list.find((m) => m.state !== 'passed');
    if (next === undefined) return { ok: false, code: 'done' };
    if (next.state === 'running' || next.state === 'validating') return { ok: false, code: 'busy' };
    if (next.state !== 'pending') return { ok: false, code: 'blocked' };
    const scope = parseScope(next.scopeJson);
    if (scope === null) return { ok: false, code: 'bad_scope' };
    const charter = await this.#deps.charter(mission.id);
    if (charter === null) return { ok: false, code: 'no_charter' };
    const lastPassed = list.filter((m) => m.state === 'passed' && m.ordinal < next.ordinal).at(-1);
    const claimed = this.#run(() => {
      const fresh = store.listMilestones(mission.id, versionId).find((m) => m.id === next.id);
      if (fresh?.state !== 'pending') return false;
      store.setMilestoneResult(next.id, { attempts: 1 });
      store.setMilestoneState(next.id, 'running');
      this.#deps.audit.append({
        missionId: mission.id,
        kind: 'milestone',
        actor: 'system',
        refStore: 'missions',
        refId: next.id,
        payload: { code: 'started', version_id: versionId, ordinal: next.ordinal, attempt: 1 },
      });
      return true;
    });
    if (!claimed) return { ok: false, code: 'busy' };
    try {
      const goal = await this.#deps.goals.start({
        missionId: mission.id,
        versionId,
        milestoneId: next.id,
        ordinal: next.ordinal,
        attempt: 1,
        firstMessage: buildMilestoneMessage({
          charter,
          specJson: version.specJson,
          scope,
          ordinal: next.ordinal,
          lastPassedSummary: lastPassed?.summaryMd ?? null,
        }),
      });
      return { ok: true, milestoneId: next.id, ordinal: next.ordinal, goalId: goal.id };
    } catch (err) {
      store.setMilestoneState(next.id, 'pending');
      throw err;
    }
  }

  async validate(mission: Mission, milestoneId: string): Promise<ValidateMilestoneResult> {
    const { store } = this.#deps;
    const found = store.listMilestones(mission.id).find((m) => m.id === milestoneId);
    const scope = found === undefined ? null : parseScope(found.scopeJson);
    const version = store.listVersions(mission.id).find((v) => v.versionId === found?.versionId);
    if (
      found === undefined ||
      scope === null ||
      version?.specJson == null ||
      version.specSha256 === null
    ) {
      return { outcome: 'not_validatable' };
    }
    const specJson = version.specJson;
    const claimed = this.#run(() => {
      const fresh = store.listMilestones(mission.id).find((m) => m.id === milestoneId);
      if (fresh?.state !== 'running') return false;
      store.setMilestoneState(milestoneId, 'validating');
      return true;
    });
    if (!claimed) return { outcome: 'not_validatable' };
    let evidence: MilestoneEvidence;
    try {
      evidence = await this.#deps.evidence.collect({
        missionId: mission.id,
        versionId: found.versionId,
        milestoneId,
        specSha256: version.specSha256,
      });
    } catch {
      evidence = {
        touched: [],
        passed: false,
        findings: ['evidence could not be read'],
        summaryMd: '',
      };
    }
    const verdict = validateMilestone(scope, evidence);
    const verdictJson = JSON.stringify(verdict);
    if (verdict.passed) {
      this.#run(() => {
        store.setMilestoneResult(milestoneId, {
          attempts: found.attempts,
          summaryMd: clipText(evidence.summaryMd, MAX_SUMMARY_CHARS),
          validatorVerdictJson: verdictJson,
        });
        store.setMilestoneState(milestoneId, 'passed');
        this.#deps.audit.append({
          missionId: mission.id,
          kind: 'validator_passed',
          actor: 'system',
          refStore: 'missions',
          refId: milestoneId,
          payload: { milestone_id: milestoneId, ordinal: found.ordinal },
        });
      });
      return { outcome: 'passed' };
    }
    const retry = found.attempts < MAX_MILESTONE_ATTEMPTS;
    this.#run(() => {
      store.setMilestoneResult(milestoneId, {
        attempts: retry ? found.attempts + 1 : found.attempts,
        validatorVerdictJson: verdictJson,
      });
      store.setMilestoneState(milestoneId, retry ? 'running' : 'parked');
      this.#deps.audit.append({
        missionId: mission.id,
        kind: 'validator_failed',
        actor: 'system',
        refStore: 'missions',
        refId: milestoneId,
        payload: {
          milestone_id: milestoneId,
          ordinal: found.ordinal,
          attempt: found.attempts,
          findings: verdict.findings,
          next: retry ? 'retry' : 'parked',
        },
      });
    });
    if (retry) {
      const charter = await this.#deps.charter(mission.id);
      const siblings = store.listMilestones(mission.id, found.versionId);
      const lastPassed = siblings
        .filter((m) => m.state === 'passed' && m.ordinal < found.ordinal)
        .at(-1);
      await this.#deps.goals.start({
        missionId: mission.id,
        versionId: found.versionId,
        milestoneId,
        ordinal: found.ordinal,
        attempt: found.attempts + 1,
        firstMessage: buildMilestoneMessage({
          charter: charter ?? { title: mission.title, outcome: '' },
          specJson,
          scope,
          ordinal: found.ordinal,
          lastPassedSummary: lastPassed?.summaryMd ?? null,
          findings: verdict.findings,
        }),
      });
      return { outcome: 'retried' };
    }
    await this.#tell(mission, found.ordinal, scope, milestoneId, verdict.findings);
    return { outcome: 'parked' };
  }

  /** A parked milestone the owner said to try again goes back to `pending`, with a fresh retry budget. */
  reopen(mission: Mission, milestoneId: string): boolean {
    const { store } = this.#deps;
    if (this.#deps.questions.answerOf(mission.id, askKey(milestoneId)) !== 'approved') return false;
    return this.#run(() => {
      const m = store.listMilestones(mission.id).find((x) => x.id === milestoneId);
      if (m?.state !== 'parked') return false;
      store.setMilestoneResult(milestoneId, { attempts: 0 });
      store.setMilestoneState(milestoneId, 'pending');
      return true;
    });
  }

  /** One question in standard mode, one FYI under YOLO (`ask` decides which), keyed by the milestone. */
  async #tell(
    mission: Mission,
    ordinal: number,
    scope: MilestoneScope,
    milestoneId: string,
    findings: readonly MilestoneFinding[],
  ): Promise<void> {
    const yolo = yoloActive(mission.mode, await this.#deps.constitution());
    await this.#deps.questions.ask({
      missionId: mission.id,
      text: [
        `Milestone ${ordinal} (${JSON.stringify(scope.title)}) failed validation twice and is parked.${yolo ? '' : ' Later milestones wait for it.'}`,
        renderFindings(findings),
      ].join('\n'),
      options: [{ label: 'Leave it parked' }, { label: 'Try it again', approve: true }],
      recommended: 0,
      key: askKey(milestoneId),
    });
  }

  #run<T>(fn: () => T): T {
    return this.#deps.atomic === undefined ? fn() : this.#deps.atomic(fn);
  }
}
